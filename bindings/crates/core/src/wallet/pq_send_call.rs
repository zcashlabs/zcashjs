//! Bonsai (ZIP 333 PQ transparent) sends against the wallet database (#453).
//!
//! Every storage step is upstream's `WalletDb` method:
//! - `propose`: `propose_pq_transparent_spend` selects discovered Bonsai coins at the
//!   account's completed discovery tip, reserves them and saves the PCZT v3 signing request;
//! - `sign`: signs the SAVED request with a transient seed signer, then
//!   `store_signed_pq_transparent_payment` verifies and commits the reply;
//! - `export` / `import`: the external-signer handoff of the same saved request;
//! - `cancel`: `cancel_pq_transparent_payment` releases an unsigned payment;
//! - `broadcast`: `pq_transparent_payment_for_broadcast_with` checks discovery and funding
//!   against the index (served from host answers, as `pq_history::sync` does) and returns the
//!   stored signed bytes, which the host submits unchanged.
//!
//! PCZT v3 carries the coin type but not the genesis block, and regtest and testnet share a
//! coin type. A reply is therefore accepted only if it combines with a payment this wallet
//! saved: one built for another chain (or altered) is refused with `NETWORK_MISMATCH` before
//! anything is stored. The seed lives only for one call; nothing secret is stored.
use rusqlite::{Connection, OptionalExtension};
use secrecy::SecretVec;
use serde_json::{Value, json};
use uuid::Uuid;
use zcash_client_backend::pq_transparent::payment::PaymentAmount;
use zcash_client_sqlite::{
    AccountUuid, WalletDb,
    error::{PqTransparentWalletError as E, SqliteClientError},
    wallet::pq_transparent::PqTransparentBalanceStatus,
};
use zcash_primitives::transaction::{Transaction, fees::zip317::FeeRule};
use zcash_protocol::consensus::{BlockHeight, BranchId, NetworkConstants, Parameters};

use super::accounts::{Failure, Result, bonsai_account, fields, string};
use super::{pq_history, pq_send};

type Db<C> =
    WalletDb<C, crate::Document, super::HostClock, rand_core::UnwrapErr<getrandom::SysRng>>;

pub(crate) fn wallet_failure(e: SqliteClientError) -> Failure {
    match e {
        SqliteClientError::PqTransparent(e) => match e {
            E::Inactive => "UNSUPPORTED_POOL".into(),
            E::DiscoveryIncomplete | E::ChainChanged => "SYNC_REQUIRED".into(),
            E::InsufficientFunds => "INSUFFICIENT_FUNDS".into(),
            E::ChangeKeyUnavailable => "CHANGE_UNAVAILABLE".into(),
            E::Payment(p) => pq_send::payment_failure(p),
            E::InvalidSigningRequest => "INVALID_PCZT".into(),
            E::UnauthorizedReply => "SIGNATURE_INVALID".into(),
            E::AlreadySigned => "ALREADY_SIGNED".into(),
            E::UnknownPayment => "NOT_FOUND".into(),
            E::InputUnavailable | E::InputImmature | E::OutputKeyHeld => "INPUT_UNAVAILABLE".into(),
            E::SignerMismatch => "SIGNER_MISMATCH".into(),
            E::PrivateRetrievalRequired => "ROLE_PRECONDITION".into(),
            _ => "BACKEND_ERROR".into(),
        },
        e => Failure::from(e),
    }
}

fn payment_id(v: &Value) -> Result<Uuid> {
    Uuid::parse_str(string(v, "paymentId")?).map_err(|_| Failure::from("INVALID_ARGUMENT"))
}

/// The wallet's target height: one past its chain tip.
fn target<C: std::borrow::BorrowMut<Connection>>(db: &Db<C>) -> Result<BlockHeight> {
    use zcash_client_backend::data_api::WalletRead;
    db.chain_height()?
        .map(|h| h + 1)
        .ok_or(Failure::from("SYNC_REQUIRED"))
}

/// The signing request this wallet saved for `id`.
fn saved<C: std::borrow::BorrowMut<Connection>>(db: &mut Db<C>, id: Uuid) -> Result<Vec<u8>> {
    let envelope: Option<Vec<u8>> = db.transactionally_with_extension(|_, ext| {
        ext.query_row(
            "SELECT envelope FROM pq_transparent_proposals WHERE id=?1 AND length(envelope)>0",
            [id],
            |r| r.get(0),
        )
        .optional()
    })?;
    envelope.ok_or(Failure::from("NOT_FOUND"))
}

/// Refuses a reply that does not combine with the payment this wallet saved: one for
/// another chain sharing the coin type, another wallet's payment, or an altered one.
/// Returns the saved payment combined with the reply, so what is completed and stored
/// is this wallet's payment plus the signer's signatures, not the signer's bytes.
fn bind<C: std::borrow::BorrowMut<Connection>>(
    db: &mut Db<C>,
    id: Uuid,
    reply: &[u8],
) -> Result<Vec<u8>> {
    let at = target(db)?;
    let params = db.params().clone();
    let saved = pq_send::import(&saved(db, id)?, &params, at)?;
    let reply = pq_send::import(reply, &params, at)?;
    saved
        .combine(reply)
        .map(|combined| combined.serialize())
        .map_err(|_| Failure::from("NETWORK_MISMATCH"))
}

fn funding(v: &Value) -> Result<Vec<Transaction>> {
    match v.get("funding") {
        None => Ok(vec![]),
        Some(Value::Array(items)) => items
            .iter()
            .map(|t| {
                let raw = t
                    .as_str()
                    .and_then(|s| hex::decode(s).ok())
                    .ok_or(Failure::from("INVALID_ARGUMENT"))?;
                Transaction::read(raw.as_slice(), BranchId::Nu8)
                    .or_else(|_| Transaction::read(raw.as_slice(), BranchId::Nu6))
                    .map_err(|_| Failure::from("INVALID_ARGUMENT"))
            })
            .collect(),
        Some(_) => Err("INVALID_ARGUMENT".into()),
    }
}

/// Txids (display order) of the transactions whose outputs the request spends. The host
/// fetches them and passes them as `funding` to `sign` / `import`.
pub(super) fn prevouts(pczt: &pczt::v3::Pczt) -> Vec<String> {
    let mut ids: Vec<String> = pczt
        .pq_transparent()
        .inputs()
        .iter()
        .map(|i| i.prevout_txid().to_string())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

fn store<C: std::borrow::BorrowMut<Connection>>(
    db: &mut Db<C>,
    id: Uuid,
    reply: &[u8],
    funding: &[Transaction],
) -> Result<Value> {
    let combined = bind(db, id, reply)?;
    let at = target(db)?;
    let reply = pq_send::complete_ironwood(&combined, db.params(), at)?;
    db.store_signed_pq_transparent_payment(id, &reply, funding)
        .map_err(wallet_failure)?;
    Ok(json!({ "paymentId": id.to_string(), "status": "signed" }))
}

/// Upstream's `Destination::from_payment_address` leaves an address with a payable
/// shielded receiver to the ordinary proposal path, but a Bonsai spend can still pay its
/// Ironwood (Orchard-protocol) receiver: upstream builds `Destination::Ironwood` outputs from
/// PQ coins (as its shielding does). The output is encrypted to the account's external
/// Ironwood OVK so the wallet can recover what it sent. Upstream has no Sapling
/// destination, so a Sapling-only recipient fails `UNSUPPORTED_POOL` (#453).
fn ironwood_destination<C: std::borrow::BorrowMut<Connection>>(
    db: &Db<C>,
    params: &crate::Document,
    account: AccountUuid,
    to: &str,
) -> Result<zcash_client_backend::pq_transparent::payment::Destination> {
    use zcash_client_backend::data_api::{Account, WalletRead};
    use zcash_keys::address::Address;
    let receiver = match Address::decode(params, to) {
        // Address-wide constraints still bind once a receiver is extracted; upstream refuses
        // expiry for ordinary and PQ recipients, so this fallback does too (#455 B9).
        Some(Address::Unified(ua))
            if ua.expiry_height().is_some() || ua.expiry_time().is_some() =>
        {
            return Err("INVALID_ADDRESS".into());
        }
        Some(Address::Unified(ua)) => ua.orchard().copied(),
        Some(_) => None,
        None => return Err("INVALID_ADDRESS".into()),
    };
    let address = receiver.ok_or(Failure::from("UNSUPPORTED_POOL"))?;
    let record = db
        .get_account(account)
        .map_err(wallet_failure)?
        .ok_or(Failure::from("ACCOUNT_NOT_FOUND"))?;
    let ovk = record
        .ufvk()
        .and_then(|k| k.orchard())
        .map(|fvk| fvk.to_ovk(orchard::keys::Scope::External));
    Ok(
        zcash_client_backend::pq_transparent::payment::Destination::Ironwood {
            network: params.network_type(),
            address,
            ovk,
        },
    )
}

pub(super) fn execute<C>(
    db: &mut Db<C>,
    op: &str,
    v: &Value,
    seed: Option<&SecretVec<u8>>,
) -> Result<Value>
where
    C: std::borrow::BorrowMut<Connection>,
{
    match op {
        "propose" => {
            fields(v, &["accountId", "to", "amount", "confirmations"])?;
            let confirmations = pq_history::confirmations(v)?;
            let account = bonsai_account(v)?;
            let to = string(v, "to")?;
            let amount = if v["amount"] == "max" {
                PaymentAmount::Max
            } else {
                PaymentAmount::Exact(super::proposal::money(v, "amount")?)
            };
            let at = target(db)?;
            let params = db.params().clone();
            // An address of another network does not decode here.
            let dest = match pq_send::destination(&params, at, to)? {
                Some(dest) => dest,
                None => ironwood_destination(db, &params, account, to)?,
            };
            // Spend at the tip discovery last completed; a stale tip asks for a sync.
            let tip = match db
                .pq_transparent_balance(account, confirmations)
                .map_err(wallet_failure)?
            {
                PqTransparentBalanceStatus::Complete(b) => b.tip,
                _ => return Err("SYNC_REQUIRED".into()),
            };
            let (id, quote) = db
                .propose_pq_transparent_spend(
                    account,
                    &tip,
                    vec![],
                    &dest,
                    amount,
                    confirmations,
                    &FeeRule::standard(),
                )
                .map_err(wallet_failure)?;
            Ok(json!({
                "paymentId": id.to_string(),
                "pczt": hex::encode(quote.pczt.serialize()),
                "recipientValue": quote.recipient_value.into_u64().to_string(),
                "changeValue": quote.change_value.into_u64().to_string(),
                "fee": quote.fee.into_u64().to_string(),
                "funding": prevouts(&quote.pczt),
                "txVersion": pq_send::PQ_TX_VERSION,
                "pcztVersion": pq_send::PQ_PCZT_VERSION,
                "coinType": params.network_type().coin_type(),
            }))
        }
        "export" => {
            fields(v, &["paymentId"])?;
            let id = payment_id(v)?;
            let bytes = saved(db, id)?;
            let at = target(db)?;
            let pczt = pq_send::import(&bytes, db.params(), at)?;
            Ok(
                json!({ "paymentId": id.to_string(), "pczt": hex::encode(&bytes), "funding": prevouts(&pczt) }),
            )
        }
        "sign" => {
            fields(v, &["paymentId", "funding"])?;
            let seed = seed.ok_or(Failure::from("INVALID_ARGUMENT"))?;
            let id = payment_id(v)?;
            let at = target(db)?;
            let params = db.params().clone();
            // Sign the request this wallet saved, never a caller-supplied one.
            let mut pczt = pq_send::import(&saved(db, id)?, &params, at)?;
            if pq_send::sign_with_seed(&mut pczt, seed, &params, at)? == 0 {
                return Err("SIGNER_MISMATCH".into());
            }
            store(db, id, &pczt.serialize(), &funding(v)?)
        }
        "import" => {
            fields(v, &["paymentId", "pczt", "funding"])?;
            let id = payment_id(v)?;
            let pczt = hex::decode(string(v, "pczt")?).map_err(|_| "INVALID_ARGUMENT")?;
            store(db, id, &pczt, &funding(v)?)
        }
        "broadcast" => {
            fields(v, &["paymentId", "replies"])?;
            let id = payment_id(v)?;
            let mut index = pq_history::Replay::new(pq_history::replies(v)?);
            let result =
                pq_history::run(db.pq_transparent_payment_for_broadcast_with(id, &mut index))?;
            let misses = index.misses.borrow();
            match result {
                Ok(raw) => {
                    let txid = Transaction::read(&raw[..], BranchId::Nu8)
                        .map_err(|_| Failure::from("INTERNAL"))?
                        .txid();
                    Ok(json!({
                        "status": "ready",
                        "paymentId": id.to_string(),
                        "txid": txid.to_string(),
                        "tx": hex::encode(&raw),
                    }))
                }
                // Every answer is checked only once all are present; nothing was recorded.
                Err(_) if !misses.is_empty() => Ok(json!({
                    "status": "needs",
                    "requests": misses.iter().map(pq_history::Request::json).collect::<Vec<_>>(),
                })),
                Err(SqliteClientError::PqTransparent(E::Index(status))) => {
                    Err(pq_history::status_failure(&status))
                }
                Err(e) => Err(wallet_failure(e)),
            }
        }
        "cancel" => {
            fields(v, &["paymentId", "confirmNoExternalSignature"])?;
            let cancelled = db
                .cancel_pq_transparent_payment(payment_id(v)?)
                .map_err(wallet_failure)?;
            Ok(json!({ "cancelled": cancelled }))
        }
        _ => Err("INVALID_ARGUMENT".into()),
    }
}

fn call(generation: u32, op: &str, input: &str, seed: Option<&SecretVec<u8>>) -> Result<Value> {
    if input.len() > 16 << 20 {
        return Err("INVALID_ARGUMENT".into());
    }
    let v: Value = serde_json::from_str(input).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    if op != "propose"
        && let Some(done) = super::pq_operation::legacy(generation, op, &v, seed)?
    {
        return Ok(done);
    }
    super::with_bonsai_wallet(generation, |db| execute(db, op, &v, seed))
}

/// `pq_send_call(generation, op, input)`: `propose`, `export`, `import`, `cancel` or
/// `broadcast`.
pub fn pq_send_call(generation: u32, op: &str, input: &str) -> std::result::Result<String, String> {
    if op == "sign" {
        return Err("INVALID_ARGUMENT".into());
    }
    call(generation, op, input, None)
        .map(|v| v.to_string())
        .map_err(|e| e.0)
}

/// Signs and stores the saved payment `input.paymentId` with a seed derived for this call
/// only. The mnemonic and passphrase enter zeroizing wrappers at once.
pub fn pq_send_sign(
    generation: u32,
    input: &str,
    mnemonic: Vec<u8>,
    passphrase: Vec<u8>,
) -> std::result::Result<String, String> {
    let (mnemonic, passphrase) = (SecretVec::new(mnemonic), SecretVec::new(passphrase));
    super::pq_address::seed_from_mnemonic(mnemonic, passphrase)
        .and_then(|seed| call(generation, "sign", input, Some(&seed)))
        .map(|v| v.to_string())
        .map_err(|e| e.0)
}

#[cfg(test)]
mod tests {
    use super::super::pq_send::tests::{TARGET, bonsai_coin, regtest, seed};
    use super::*;
    use std::collections::HashMap;
    use zcash_client_backend::data_api::{AccountBirthday, WalletWrite, chain::ChainState};
    use zcash_client_sqlite::wallet::init::WalletMigrator;
    use zcash_primitives::block::BlockHash;

    const MINED: u64 = 6;

    fn hash(h: u64) -> String {
        hex::encode([h as u8; 32])
    }

    /// Answers every discovery request like an index on which `funding` paying `to` was
    /// mined at [`MINED`] and nothing else touches the account's receivers.
    fn answer(request: &Value, to: &str, funding: &[u8]) -> Value {
        let block = |h: u64| json!({"height": h, "hash": hash(h), "prevHash": hash(h - 1)});
        match request["method"].as_str().unwrap() {
            "getLightdInfo" => json!({"pqTransparentSupport": true, "chainName": "regtest"}),
            "getBlock" => block(request["height"].as_u64().unwrap()),
            "getBlockRange" => {
                let (s, e) = (
                    request["start"].as_u64().unwrap(),
                    request["end"].as_u64().unwrap(),
                );
                Value::Array((s.min(e)..=s.max(e)).map(block).collect())
            }
            "getTaddressTransactions" => {
                let (s, e) = (
                    request["start"].as_u64().unwrap(),
                    request["end"].as_u64().unwrap(),
                );
                if request["address"] == to && (s..=e).contains(&MINED) {
                    json!([{"data": hex::encode(funding), "height": MINED}])
                } else {
                    json!([])
                }
            }
            m => panic!("unexpected request {m}"),
        }
    }

    /// #453 regression: a Bonsai payment into the account's own Ironwood UA, signed by an
    /// external PQ signer that signs only the PQ inputs, imports: the wallet IO-finalizes
    /// and proves the Ironwood bundle. Before, import failed SIGNATURE_INVALID.
    #[test]
    fn bonsai_payment_into_ironwood_signs_proves_and_imports() {
        let path = std::env::temp_dir().join(format!("pq-send-iw-{}.sqlite", Uuid::new_v4()));
        let net = regtest();
        let seed = seed();
        let mut db: Db<Connection> = WalletDb::for_path(
            &path,
            net.clone(),
            super::super::HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        )
        .unwrap();
        WalletMigrator::new().init_or_migrate(&mut db).unwrap();
        // As the bound wallet handle is configured.
        db.set_transparent_ledger_mode(
            zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
        );
        let birthday =
            AccountBirthday::from_parts(ChainState::empty(1.into(), BlockHash([0; 32])), None);
        let (account, _) = db
            .create_account_from_new_seed("pq", &seed, &birthday, None)
            .unwrap();
        // Deep enough that the received coin has the default untrusted confirmations.
        db.update_chain_tip(29.into()).unwrap();
        let at: BlockHeight = 30.into();
        let issued = super::super::pq_address::issue(&mut db, account, &seed, true).unwrap();
        let our_address = issued["address"].as_str().unwrap().to_owned();
        let account_id = account.expose_uuid().to_string();

        // Before discovery completes nothing can be proposed.
        let other = SecretVec::new(vec![3u8; 32]);
        let (_, recipient) = bonsai_coin(&other, 0, 1);
        let propose =
            json!({"accountId": account_id, "to": recipient.address(), "amount": "1000000"});
        assert_eq!(
            execute(&mut db, "propose", &propose, None).unwrap_err().0,
            "SYNC_REQUIRED"
        );

        // A funding transaction from another seed paying our first Bonsai key.
        let (theirs, _) = bonsai_coin(&other, 1, 9_000_000);
        let to_us = pq_send::destination(&net, TARGET.into(), &our_address)
            .unwrap()
            .unwrap();
        let q = pq_send::quote(
            &net,
            TARGET.into(),
            &[theirs],
            &to_us,
            PaymentAmount::Max,
            None,
        )
        .unwrap();
        let mut f = pq_send::import(&q.pczt.serialize(), &net, TARGET.into()).unwrap();
        assert_eq!(
            pq_send::sign_with_seed(&mut f, &other, &net, TARGET.into()).unwrap(),
            1
        );
        let (_, funding_raw) =
            pq_send::verify_and_extract(&q.pczt.serialize(), &f.serialize(), &net, TARGET.into())
                .unwrap();

        // Upstream discovery from synthetic answers until it completes.
        let mut replies = HashMap::new();
        let mut done = false;
        for _ in 0..64 {
            let out = super::super::pq_history::sync(
                &mut db,
                account,
                replies.clone(),
                zcash_client_backend::data_api::wallet::ConfirmationsPolicy::default(),
            )
            .unwrap();
            match out["status"].as_str().unwrap() {
                "complete" => {
                    assert_eq!(out["history"].as_array().unwrap().len(), 1, "{out}");
                    done = true;
                    break;
                }
                "needs" => {
                    for r in out["requests"].as_array().unwrap() {
                        replies.insert(
                            r["id"].as_str().unwrap().to_owned(),
                            answer(r, &our_address, &funding_raw),
                        );
                    }
                }
                s => panic!("{s}: {out}"),
            }
        }
        assert!(done, "discovery did not complete");

        use zcash_client_backend::data_api::{Account, WalletRead};
        use zcash_keys::address::UnifiedAddress;
        let _ = (&propose, at);
        let ufvk = db
            .get_account(account)
            .unwrap()
            .unwrap()
            .ufvk()
            .unwrap()
            .clone();
        let orchard = ufvk
            .orchard()
            .unwrap()
            .address_at(0u32, orchard::keys::Scope::External);
        let ironwood = UnifiedAddress::from_receivers(Some(orchard), None, None, None, None)
            .unwrap()
            .encode(&net);
        let p = execute(
            &mut db,
            "propose",
            &json!({"accountId": account_id, "to": ironwood, "amount": "1500000"}),
            None,
        )
        .unwrap();
        let id = p["paymentId"].as_str().unwrap().to_owned();
        let request = hex::decode(p["pczt"].as_str().unwrap()).unwrap();
        let now = target(&db).unwrap();
        let mut signed = pq_send::import(&request, &net, now).unwrap();
        assert_eq!(
            pq_send::sign_with_seed(&mut signed, &seed, &net, now).unwrap(),
            1
        );
        let signed = signed.serialize();
        // The completed reply extracts with a verifying Ironwood proof.
        let completed = pq_send::complete_ironwood(&signed, &net, now).unwrap();
        let tx = pq_send::import(&completed, &net, now)
            .unwrap()
            .finalize()
            .unwrap()
            .extract()
            .unwrap();
        let bundle = tx.ironwood_bundle().expect("ironwood bundle");
        let vk = orchard::circuit::VerifyingKey::build(bundle.bundle_version().circuit_version());
        bundle.verify_proof(&vk).unwrap();
        // Completing is idempotent on a reply that is already complete.
        assert_eq!(
            pq_send::complete_ironwood(&completed, &net, now).unwrap(),
            completed
        );
        let out = execute(
            &mut db,
            "import",
            &json!({"paymentId": id, "pczt": hex::encode(&signed), "funding": [hex::encode(&funding_raw)]}),
            None,
        )
        .unwrap();
        assert_eq!(out["status"], "signed");
        drop(db);
        std::fs::remove_file(&path).ok();
    }

    /// Reserve → sign → verify over a wallet whose Bonsai receipt was recorded by upstream
    /// discovery (`pq_history::sync`) from synthetic index answers.
    #[test]
    fn bonsai_send_reserves_signs_and_binds_replies_to_this_wallet() {
        let path = std::env::temp_dir().join(format!("pq-send-call-{}.sqlite", Uuid::new_v4()));
        let net = regtest();
        let seed = seed();
        let mut db: Db<Connection> = WalletDb::for_path(
            &path,
            net.clone(),
            super::super::HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        )
        .unwrap();
        WalletMigrator::new().init_or_migrate(&mut db).unwrap();
        // As the bound wallet handle is configured.
        db.set_transparent_ledger_mode(
            zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
        );
        let birthday =
            AccountBirthday::from_parts(ChainState::empty(1.into(), BlockHash([0; 32])), None);
        let (account, _) = db
            .create_account_from_new_seed("pq", &seed, &birthday, None)
            .unwrap();
        // Deep enough that the received coin has the default untrusted confirmations.
        db.update_chain_tip(29.into()).unwrap();
        let at: BlockHeight = 30.into();
        let issued = super::super::pq_address::issue(&mut db, account, &seed, true).unwrap();
        let our_address = issued["address"].as_str().unwrap().to_owned();
        let account_id = account.expose_uuid().to_string();

        // Before discovery completes nothing can be proposed.
        let other = SecretVec::new(vec![3u8; 32]);
        let (_, recipient) = bonsai_coin(&other, 0, 1);
        let propose =
            json!({"accountId": account_id, "to": recipient.address(), "amount": "1000000"});
        assert_eq!(
            execute(&mut db, "propose", &propose, None).unwrap_err().0,
            "SYNC_REQUIRED"
        );

        // Invalid amounts fail before discovery. Zero and max pass amount parsing.
        for amount in ["01", "+1", "1.0", "2100000000000001", "0", "max"] {
            let mut input = propose.clone();
            input["amount"] = json!(amount);
            let expected = match amount {
                "0" | "max" => "SYNC_REQUIRED",
                _ => "INVALID_ARGUMENT",
            };
            assert_eq!(
                execute(&mut db, "propose", &input, None).unwrap_err().0,
                expected
            );
        }

        // A funding transaction from another seed paying our first Bonsai key.
        let (theirs, _) = bonsai_coin(&other, 1, 9_000_000);
        let to_us = pq_send::destination(&net, TARGET.into(), &our_address)
            .unwrap()
            .unwrap();
        let q = pq_send::quote(
            &net,
            TARGET.into(),
            &[theirs],
            &to_us,
            PaymentAmount::Max,
            None,
        )
        .unwrap();
        let mut f = pq_send::import(&q.pczt.serialize(), &net, TARGET.into()).unwrap();
        assert_eq!(
            pq_send::sign_with_seed(&mut f, &other, &net, TARGET.into()).unwrap(),
            1
        );
        let (_, funding_raw) =
            pq_send::verify_and_extract(&q.pczt.serialize(), &f.serialize(), &net, TARGET.into())
                .unwrap();

        // Upstream discovery from synthetic answers until it completes.
        let mut replies = HashMap::new();
        let mut done = false;
        for _ in 0..64 {
            let out = super::super::pq_history::sync(
                &mut db,
                account,
                replies.clone(),
                zcash_client_backend::data_api::wallet::ConfirmationsPolicy::default(),
            )
            .unwrap();
            match out["status"].as_str().unwrap() {
                "complete" => {
                    assert_eq!(out["history"].as_array().unwrap().len(), 1, "{out}");
                    done = true;
                    break;
                }
                "needs" => {
                    for r in out["requests"].as_array().unwrap() {
                        replies.insert(
                            r["id"].as_str().unwrap().to_owned(),
                            answer(r, &our_address, &funding_raw),
                        );
                    }
                }
                s => panic!("{s}: {out}"),
            }
        }
        assert!(done, "discovery did not complete");

        // #453 regression: a Bonsai spend pays the account's own Ironwood UA (upstream's
        // Destination::Ironwood); a Sapling-only UA is refused with UNSUPPORTED_POOL.
        {
            use zcash_client_backend::data_api::{Account, WalletRead};
            use zcash_keys::address::UnifiedAddress;
            let ufvk = db
                .get_account(account)
                .unwrap()
                .unwrap()
                .ufvk()
                .unwrap()
                .clone();
            let orchard = ufvk
                .orchard()
                .unwrap()
                .address_at(0u32, orchard::keys::Scope::External);
            let ironwood = UnifiedAddress::from_receivers(Some(orchard), None, None, None, None)
                .unwrap()
                .encode(&net);
            let p = execute(
                &mut db,
                "propose",
                &json!({"accountId": account_id, "to": ironwood, "amount": "1500000"}),
                None,
            )
            .unwrap();
            assert_eq!(p["recipientValue"], "1500000");
            let id = p["paymentId"].as_str().unwrap();
            assert_eq!(
                execute(&mut db, "cancel", &json!({"paymentId": id}), None).unwrap()["cancelled"],
                true
            );
            let (_, sapling) = ufvk.sapling().unwrap().default_address();
            let sapling = UnifiedAddress::from_receivers(None, Some(sapling), None, None, None)
                .unwrap()
                .encode(&net);
            assert_eq!(
                execute(
                    &mut db,
                    "propose",
                    &json!({"accountId": account_id, "to": sapling, "amount": "1500000"}),
                    None,
                )
                .unwrap_err()
                .0,
                "UNSUPPORTED_POOL"
            );
            // B9 (#453): an address-wide expiry still binds after a receiver is chosen, as
            // upstream enforces for ordinary and PQ recipients; an expiring Ironwood address
            // is refused before anything is reserved.
            for (height, time) in [
                (Some(1_000_000u32.into()), None),
                (None, Some(4_000_000_000u64)),
            ] {
                let expiring =
                    UnifiedAddress::from_receivers(Some(orchard), None, None, height, time)
                        .unwrap()
                        .encode_revision(&net, zcash_address::unified::Revision::R2)
                        .unwrap();
                assert_eq!(
                    execute(
                        &mut db,
                        "propose",
                        &json!({"accountId": account_id, "to": expiring, "amount": "1500000"}),
                        None,
                    )
                    .unwrap_err()
                    .0,
                    "INVALID_ADDRESS"
                );
            }
        }

        // Propose: upstream selects and reserves the discovered coin; PCZT v3 for regtest.
        // The wallet's only coin is still selectable, so neither expiring address above
        // reserved it (#455 B9).
        let p = execute(&mut db, "propose", &propose, None).unwrap();
        let id = p["paymentId"].as_str().unwrap().to_owned();
        let request = hex::decode(p["pczt"].as_str().unwrap()).unwrap();
        assert_eq!(&request[..8], b"PCZT\x03\x00\x00\x00");
        assert_eq!(p["txVersion"], 7);
        assert_eq!(p["funding"].as_array().unwrap().len(), 1);
        let export = execute(&mut db, "export", &json!({"paymentId": id}), None).unwrap();
        assert_eq!(export["pczt"], p["pczt"]);

        // A reply that is not this wallet's saved payment (here: another wallet's request on
        // the same coin type) is refused before anything is stored.
        let (stranger, _) = bonsai_coin(&other, 2, 7_000_000);
        let foreign = pq_send::quote(&net, at, &[stranger], &to_us, PaymentAmount::Max, None)
            .unwrap()
            .pczt
            .serialize();
        let import = |pczt: &[u8], funding: &[u8]| json!({"paymentId": id, "pczt": hex::encode(pczt), "funding": [hex::encode(funding)]});
        assert_eq!(
            execute(&mut db, "import", &import(&foreign, &funding_raw), None)
                .unwrap_err()
                .0,
            "NETWORK_MISMATCH"
        );
        // Other envelope versions are refused.
        let mut v2 = request.clone();
        v2[4] = 2;
        assert_eq!(
            execute(&mut db, "import", &import(&v2, &funding_raw), None)
                .unwrap_err()
                .0,
            "UNSUPPORTED_VERSION"
        );
        // The unsigned request is not an authorization.
        assert_eq!(
            execute(&mut db, "import", &import(&request, &funding_raw), None)
                .unwrap_err()
                .0,
            "SIGNATURE_INVALID"
        );
        // A wrong seed signs nothing.
        let sign = json!({"paymentId": id, "funding": [hex::encode(&funding_raw)]});
        assert_eq!(
            execute(&mut db, "sign", &sign, Some(&other)).unwrap_err().0,
            "SIGNER_MISMATCH"
        );

        // External signer: sign the exported request outside the wallet, import the reply.
        let mut external = pq_send::import(&request, &net, at).unwrap();
        assert_eq!(
            pq_send::sign_with_seed(&mut external, &seed, &net, at).unwrap(),
            1
        );
        let reply = external.serialize();
        // Upstream verifies the reply and the extracted v7 transaction.
        pq_send::verify_and_extract(&request, &reply, &net, at).unwrap();
        // The wallet's own path: the transient seed signer signs the saved request and
        // upstream verifies and commits it.
        let stored = execute(&mut db, "sign", &sign, Some(&seed)).unwrap();
        assert_eq!(stored["status"], "signed");
        // The external reply for the same payment is accepted if identical, else refused
        // as a second, different signing; it is never stored twice.
        match execute(&mut db, "import", &import(&reply, &funding_raw), None) {
            Ok(v) => assert_eq!(v["status"], "signed"),
            Err(e) => assert_eq!(e.0, "ALREADY_SIGNED"),
        }
        // Broadcast: upstream's checked step, served from host answers. It first lists the
        // index reads it needs and records nothing.
        let stored_tx: Vec<u8> = db
            .transactionally_with_extension(|_, ext| {
                ext.query_row(
                    "SELECT signed_tx FROM pq_transparent_proposals WHERE id=?1",
                    [Uuid::parse_str(&id).unwrap()],
                    |r| r.get(0),
                )
            })
            .unwrap();
        let broadcast = |db: &mut Db<Connection>, replies: &HashMap<String, Value>| {
            execute(
                db,
                "broadcast",
                &json!({"paymentId": id, "replies": replies}),
                None,
            )
        };
        let mut replies = HashMap::new();
        let tip = json!({"height": 29, "hash": hash(29)});
        let mut asked = vec![];
        loop {
            let needs = broadcast(&mut db, &replies).unwrap();
            if needs["status"] == "ready" {
                break;
            }
            assert_eq!(needs["status"], "needs", "{needs}");
            for r in needs["requests"].as_array().unwrap() {
                let answer = match r["method"].as_str().unwrap() {
                    "getLatestBlock" => tip.clone(),
                    _ => answer(r, &our_address, &funding_raw),
                };
                asked.push(r["id"].as_str().unwrap().to_owned());
                assert!(
                    replies
                        .insert(r["id"].as_str().unwrap().to_owned(), answer)
                        .is_none()
                );
            }
        }
        // A Bonsai-coin payment has no legacy funding to look up.
        // Each tip read is its own request, fetched in turn.
        assert_eq!(asked, ["info", "latest", "latest:2"]);
        // An index at another block than the wallet's discovery fails the checks.
        let mut forked = replies.clone();
        forked.insert("latest".into(), json!({"height": 29, "hash": hash(77)}));
        assert_eq!(broadcast(&mut db, &forked).unwrap_err().0, "SYNC_REQUIRED");
        // An index that does not index PQ receivers is refused before anything is read.
        let mut unsupported = replies.clone();
        unsupported.insert(
            "info".into(),
            json!({"pqTransparentSupport": false, "chainName": "regtest"}),
        );
        assert_eq!(
            broadcast(&mut db, &unsupported).unwrap_err().0,
            "METHOD_NOT_SUPPORTED"
        );
        // Consistent answers return upstream's stored signed bytes exactly, on every retry.
        for _ in 0..2 {
            let ready = broadcast(&mut db, &replies).unwrap();
            assert_eq!(ready["status"], "ready", "{ready}");
            assert_eq!(
                hex::decode(ready["tx"].as_str().unwrap()).unwrap(),
                stored_tx
            );
            let tx = Transaction::read(&stored_tx[..], BranchId::Nu8).unwrap();
            assert_eq!(ready["txid"], tx.txid().to_string());
        }
        // Unknown payment.
        let unknown_bcast = json!({"paymentId": Uuid::new_v4().to_string(), "replies": replies});
        assert_eq!(
            execute(&mut db, "broadcast", &unknown_bcast, None)
                .unwrap_err()
                .0,
            "NOT_FOUND"
        );
        // The signed payment can no longer be cancelled.
        assert_eq!(
            execute(&mut db, "cancel", &json!({"paymentId": id}), None).unwrap()["cancelled"],
            false
        );
        // Unknown payment.
        let unknown = json!({"paymentId": Uuid::new_v4().to_string()});
        assert_eq!(
            execute(&mut db, "export", &unknown, None).unwrap_err().0,
            "NOT_FOUND"
        );
        drop(db);

        let bytes = std::fs::read(&path).unwrap();
        let contains = |needle: &[u8]| bytes.windows(needle.len()).any(|w| w == needle);
        assert!(!contains(
            &secrecy::ExposeSecret::expose_secret(&seed)[..32]
        ));
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn sign_is_only_reachable_with_a_mnemonic() {
        assert_eq!(
            pq_send_call(0, "sign", "{}").unwrap_err(),
            "INVALID_ARGUMENT"
        );
    }
}
