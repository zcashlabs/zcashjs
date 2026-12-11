//! Bonsai (ZIP 333 PQ transparent) sends against the wallet database (#453).
//!
//! Every storage step is upstream's `WalletDb` method:
//! - `propose`: `propose_pq_transparent_spend` selects discovered Bonsai coins at the
//!   account's completed discovery tip, reserves them and saves the PCZT v3 signing request;
//! - `sign`: signs the SAVED request with a transient seed signer, then
//!   `store_signed_pq_transparent_payment` verifies and commits the reply;
//! - `export` / `import`: the external-signer handoff of the same saved request;
//! - `cancel`: `cancel_pq_transparent_payment` releases an unsigned payment.
//!
//! PCZT v3 carries the coin type but not the genesis block, and regtest and testnet share a
//! coin type. A reply is therefore accepted only if it combines with a payment this wallet
//! saved: one built for another chain (or altered) is refused with `NETWORK_MISMATCH` before
//! anything is stored. The seed lives only for one call; nothing secret is stored.
use rusqlite::{Connection, OptionalExtension};
use secrecy::SecretVec;
use serde_json::{Value, json};
use uuid::Uuid;
use zcash_client_backend::{
    data_api::wallet::ConfirmationsPolicy,
    pq_transparent::payment::PaymentAmount,
    proto::service::BlockId,
};
use zcash_client_sqlite::{
    AccountUuid, WalletDb,
    error::{PqTransparentWalletError as E, SqliteClientError},
    wallet::pq_transparent::PqTransparentBalanceStatus,
};
use zcash_primitives::transaction::{Transaction, fees::zip317::FeeRule};
use zcash_protocol::{
    consensus::{BlockHeight, BranchId, NetworkConstants, Parameters},
    value::Zatoshis,
};

use super::accounts::{Failure, Result, fields};
use super::pq_send;

type Db<C> = WalletDb<C, crate::Document, super::HostClock, rand_core::UnwrapErr<getrandom::SysRng>>;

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
    v.get("paymentId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or(Failure::from("INVALID_ARGUMENT"))
}

fn hex_field(v: &Value, name: &str) -> Result<Vec<u8>> {
    v.get(name)
        .and_then(Value::as_str)
        .and_then(|s| hex::decode(s).ok())
        .ok_or(Failure::from("INVALID_ARGUMENT"))
}

/// The wallet's target height: one past its chain tip.
fn target<C: std::borrow::BorrowMut<Connection>>(
    db: &Db<C>,
) -> Result<BlockHeight> {
    use zcash_client_backend::data_api::WalletRead;
    db.chain_height()?
        .map(|h| h + 1)
        .ok_or(Failure::from("SYNC_REQUIRED"))
}

/// The signing request this wallet saved for `id`.
fn saved<C: std::borrow::BorrowMut<Connection>>(
    db: &mut Db<C>,
    id: Uuid,
) -> Result<Vec<u8>> {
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
fn bind<C: std::borrow::BorrowMut<Connection>>(
    db: &mut Db<C>,
    id: Uuid,
    reply: &[u8],
) -> Result<()> {
    let at = target(db)?;
    let params = db.params().clone();
    let saved = pq_send::import(&saved(db, id)?, &params, at)?;
    let reply = pq_send::import(reply, &params, at)?;
    saved
        .combine(reply)
        .map(drop)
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
fn prevouts(pczt: &pczt::v3::Pczt) -> Vec<String> {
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
    bind(db, id, reply)?;
    db.store_signed_pq_transparent_payment(id, reply, funding)
        .map_err(wallet_failure)?;
    Ok(json!({ "paymentId": id.to_string(), "status": "signed" }))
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
            fields(v, &["accountId", "to", "amount"])?;
            let account = v
                .get("accountId")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                .map(AccountUuid::from_uuid)
                .ok_or(Failure::from("INVALID_ARGUMENT"))?;
            let to = v.get("to").and_then(Value::as_str).ok_or(Failure::from("INVALID_ARGUMENT"))?;
            let amount = match v.get("amount").and_then(Value::as_str) {
                Some("max") => PaymentAmount::Max,
                Some(s) => {
                    let n: u64 = s.parse().map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
                    if n.to_string() != s {
                        return Err("INVALID_ARGUMENT".into());
                    }
                    PaymentAmount::Exact(
                        Zatoshis::from_u64(n).map_err(|_| Failure::from("INVALID_ARGUMENT"))?,
                    )
                }
                None => return Err("INVALID_ARGUMENT".into()),
            };
            let at = target(db)?;
            let params = db.params().clone();
            // An address of another network does not decode here.
            let dest = pq_send::destination(&params, at, to)?.ok_or(Failure::from("INVALID_ADDRESS"))?;
            // Spend at the tip discovery last completed; a stale tip asks for a sync.
            let tip = match db
                .pq_transparent_balance(account, ConfirmationsPolicy::default())
                .map_err(wallet_failure)?
            {
                PqTransparentBalanceStatus::Complete(b) => BlockId { height: b.tip.height, hash: b.tip.hash.clone() },
                _ => return Err("SYNC_REQUIRED".into()),
            };
            let (id, quote) = db
                .propose_pq_transparent_spend(
                    account,
                    &tip,
                    vec![],
                    &dest,
                    amount,
                    ConfirmationsPolicy::default(),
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
            let pczt = pq_send::import(&bytes, &db.params().clone(), at)?;
            Ok(json!({ "paymentId": id.to_string(), "pczt": hex::encode(&bytes), "funding": prevouts(&pczt) }))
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
            store(db, id, &hex_field(v, "pczt")?, &funding(v)?)
        }
        "cancel" => {
            fields(v, &["paymentId"])?;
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
    super::DOMAIN.with(|domain| {
        let mut domain = domain
            .try_borrow_mut()
            .map_err(|_| Failure::from("STORAGE_BUSY"))?;
        if domain.failed.is_some() {
            return Err("DOMAIN_INVALID".into());
        }
        let active = domain
            .active
            .iter_mut()
            .find(|a| a.generation == generation)
            .ok_or(Failure::from("STALE_HANDLE"))?;
        execute(&mut active.wallet, op, &v, seed)
    })
}

/// `pq_send_call(generation, op, input)`: `propose`, `export`, `import` or `cancel`.
pub fn pq_send_call(generation: u32, op: &str, input: &str) -> std::result::Result<String, String> {
    if op == "sign" {
        return Err("INVALID_ARGUMENT".into());
    }
    call(generation, op, input, None).map(|v| v.to_string()).map_err(|e| e.0)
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
                let (s, e) = (request["start"].as_u64().unwrap(), request["end"].as_u64().unwrap());
                Value::Array((s.min(e)..=s.max(e)).map(block).collect())
            }
            "getTaddressTransactions" => {
                let (s, e) = (request["start"].as_u64().unwrap(), request["end"].as_u64().unwrap());
                if request["address"] == to && (s..=e).contains(&MINED) {
                    json!([{"data": hex::encode(funding), "height": MINED}])
                } else {
                    json!([])
                }
            }
            m => panic!("unexpected request {m}"),
        }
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
        let (account, _) = db.create_account_from_new_seed("pq", &seed, &birthday, None).unwrap();
        // Deep enough that the received coin has the default untrusted confirmations.
        db.update_chain_tip(29.into()).unwrap();
        let at: BlockHeight = 30.into();
        let issued = super::super::pq_address::issue(&mut db, account, &seed, true).unwrap();
        let our_address = issued["address"].as_str().unwrap().to_owned();
        let account_id = account.expose_uuid().to_string();

        // Before discovery completes nothing can be proposed.
        let other = SecretVec::new(vec![3u8; 32]);
        let (_, recipient) = bonsai_coin(&other, 0, 1);
        let propose = json!({"accountId": account_id, "to": recipient.address(), "amount": "1000000"});
        assert_eq!(execute(&mut db, "propose", &propose, None).unwrap_err().0, "SYNC_REQUIRED");

        // A funding transaction from another seed paying our first Bonsai key.
        let (theirs, _) = bonsai_coin(&other, 1, 9_000_000);
        let to_us = pq_send::destination(&net, TARGET.into(), &our_address).unwrap().unwrap();
        let q = pq_send::quote(&net, TARGET.into(), &[theirs], &to_us, PaymentAmount::Max, None).unwrap();
        let mut f = pq_send::import(&q.pczt.serialize(), &net, TARGET.into()).unwrap();
        assert_eq!(pq_send::sign_with_seed(&mut f, &other, &net, TARGET.into()).unwrap(), 1);
        let (_, funding_raw) =
            pq_send::verify_and_extract(&q.pczt.serialize(), &f.serialize(), &net, TARGET.into()).unwrap();

        // Upstream discovery from synthetic answers until it completes.
        let mut replies = HashMap::new();
        let mut done = false;
        for _ in 0..64 {
            let out = super::super::pq_history::sync(&mut db, account, replies.clone()).unwrap();
            match out["status"].as_str().unwrap() {
                "complete" => {
                    assert_eq!(out["history"].as_array().unwrap().len(), 1, "{out}");
                    done = true;
                    break;
                }
                "needs" => {
                    for r in out["requests"].as_array().unwrap() {
                        replies.insert(r["id"].as_str().unwrap().to_owned(), answer(r, &our_address, &funding_raw));
                    }
                }
                s => panic!("{s}: {out}"),
            }
        }
        assert!(done, "discovery did not complete");

        // Propose: upstream selects and reserves the discovered coin; PCZT v3 for regtest.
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
        assert_eq!(execute(&mut db, "import", &import(&foreign, &funding_raw), None).unwrap_err().0, "NETWORK_MISMATCH");
        // Other envelope versions are refused.
        let mut v2 = request.clone();
        v2[4] = 2;
        assert_eq!(execute(&mut db, "import", &import(&v2, &funding_raw), None).unwrap_err().0, "UNSUPPORTED_VERSION");
        // The unsigned request is not an authorization.
        assert_eq!(execute(&mut db, "import", &import(&request, &funding_raw), None).unwrap_err().0, "SIGNATURE_INVALID");
        // A wrong seed signs nothing.
        let sign = json!({"paymentId": id, "funding": [hex::encode(&funding_raw)]});
        assert_eq!(execute(&mut db, "sign", &sign, Some(&other)).unwrap_err().0, "SIGNER_MISMATCH");

        // External signer: sign the exported request outside the wallet, import the reply.
        let mut external = pq_send::import(&request, &net, at).unwrap();
        assert_eq!(pq_send::sign_with_seed(&mut external, &seed, &net, at).unwrap(), 1);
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
        // The signed payment can no longer be cancelled.
        assert_eq!(execute(&mut db, "cancel", &json!({"paymentId": id}), None).unwrap()["cancelled"], false);
        // Unknown payment.
        let unknown = json!({"paymentId": Uuid::new_v4().to_string()});
        assert_eq!(execute(&mut db, "export", &unknown, None).unwrap_err().0, "NOT_FOUND");
        drop(db);

        let bytes = std::fs::read(&path).unwrap();
        let contains = |needle: &[u8]| bytes.windows(needle.len()).any(|w| w == needle);
        assert!(!contains(&secrecy::ExposeSecret::expose_secret(&seed)[..32]));
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn sign_is_only_reachable_with_a_mnemonic() {
        assert_eq!(pq_send_call(0, "sign", "{}").unwrap_err(), "INVALID_ARGUMENT");
    }
}
