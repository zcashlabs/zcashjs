//! PQ v7 (Bonsai) payments as operations of the one SDK journal (#459).
//!
//! A PQ operation is an `ext_wallet_proposals` root of kind 1 with the shared sequence,
//! idempotency and revision, plus one `ext_wallet_pq_operations` row naming the engine
//! payment. The engine owns everything else: the signing request (which, for an
//! Ironwood-funded payment, holds the account's full viewing key), reservations and the
//! signed transaction. The journal keeps the association, the immutable review, external
//! exposure, the verified reply digest and, once signed, a source-1 finalized step (txid and
//! digest only).
//!
//! Every write that pairs an engine effect with a journal fact is one wallet transaction
//! (`transactionally_with_extension` and the fork's `*_in_tx` methods): proposal with root,
//! signed store with finalized step, cancel with abandonment, and broadcast admission with
//! the submission attempt. Proving and signing run between transactions; the commit
//! revalidates what they started from.
//!
//! Commands (`pq_operation_call`): `pq_propose`, `pq_get`, `pq_export`, `pq_import`,
//! `pq_cancel`, `pq_broadcast`. Local signing: `pq_operation_sign` (Ironwood funding, with
//! the bound signer token's spending key) and `pq_operation_sign_bonsai` (Bonsai funding,
//! with a mnemonic for this call only). Reads, observation and attempt completion use the
//! ordinary `payment_*` commands.
use super::accounts::{Failure, Result, fields, string};
use super::pq_send_call::wallet_failure;
use rusqlite::{OptionalExtension, params};
use secrecy::{ExposeSecret, SecretVec};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zcash_client_backend::{
    data_api::{Account, WalletRead},
    pq_transparent::payment::{Destination, PaymentAmount},
    proto::service::BlockId,
};
use zcash_client_sqlite::{
    AccountUuid, ExtensionTransaction,
    error::SqliteClientError,
    wallet::pq_transparent::{
        MAX_PQ_PAYMENT_PAGE, PqPaymentSummary, PqSenderDiscovery, PqTransparentBalanceStatus,
    },
};
use zcash_primitives::transaction::{Transaction, fees::zip317::FeeRule};
use zcash_protocol::consensus::{BlockHeight, BranchId, NetworkConstants, Parameters};

/// External exposure of the signing request: never, handed to an external signer (recorded
/// before the request is returned), or unknown (a payment made before the journal knew it).
const EXPOSURE: [&str; 3] = ["none", "external", "unknown"];

fn operation_id(v: &Value) -> Result<(String, Vec<u8>)> {
    let text = string(v, "operationId")?;
    Ok((text.to_owned(), super::payment::id(text)?))
}

/// The journal facts of a PQ operation.
pub(super) struct Row {
    pub(super) payment: Uuid,
    pub(super) route: String,
    pub(super) review: Value,
    pub(super) exposure: i64,
    pub(super) reply: Option<Vec<u8>>,
}

/// A restricted operation has no usable review (a backfilled request whose effects nobody
/// reviewed): it can be cancelled, never authorized.
fn restricted(row: &Row) -> bool {
    row.review["restricted"] != json!(false)
}

fn row(ext: &ExtensionTransaction<'_>, operation: &[u8]) -> Result<Row> {
    let (payment, route, review, exposure, reply): (Vec<u8>, String, String, i64, Option<Vec<u8>>) = ext
        .query_row(
            "SELECT payment,route,review,exposure,reply FROM ext_wallet_pq_operations WHERE operation=?1",
            [operation],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?
        .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
    Ok(Row {
        payment: Uuid::from_slice(&payment).map_err(|_| Failure::from("STORAGE_ERROR"))?,
        route,
        review: serde_json::from_str(&review).map_err(|_| Failure::from("STORAGE_ERROR"))?,
        exposure,
        reply,
    })
}

/// The immutable review of a PQ operation (for the shared submission code).
pub(super) fn stored_review(ext: &ExtensionTransaction<'_>, operation: &[u8]) -> Result<Value> {
    Ok(row(ext, operation)?.review)
}

/// The source-1 finalized step: the engine's signed transaction by identity. The bytes
/// stay with the engine; broadcast admission returns them and checks them against this row.
pub(super) fn finalized_step(
    ext: &ExtensionTransaction<'_>,
    operation_id: &str,
    operation: &[u8],
    step: u32,
) -> Result<Value> {
    let found: Option<(Vec<u8>, Vec<u8>)> = ext
        .query_row(
            "SELECT txid,digest FROM ext_wallet_finalized WHERE operation=?1 AND step=?2 AND source=1",
            params![operation, step],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((txid, digest)) = found else {
        return Ok(Value::Null);
    };
    let txid: [u8; 32] = txid
        .try_into()
        .map_err(|_| Failure::from("STORAGE_ERROR"))?;
    Ok(
        json!({"operationId":operation_id,"stepIndex":step,"artifactId":null,
        "txid":zcash_protocol::TxId::from_bytes(txid).to_string(),"bytes":null,
        "exactBytesSha256":hex::encode(digest),"revision":super::revision::read(ext)?}),
    )
}

fn summary_json(s: Option<&PqPaymentSummary>) -> Value {
    match s {
        None => json!({"present":false}),
        Some(s) => json!({"present":true,"signed":s.is_signed(),"requestRetained":s.has_envelope(),
            "holdActive":s.hold_active,"reservedOutpoints":s.reserved_outpoints,"lockedNotes":s.locked_notes,
            "expiryHeight":s.expiry_height.map(u32::from)}),
    }
}

/// The shared `PaymentState` of a PQ operation, with the engine's facts under `state.pq`.
/// An operation whose request left the wallet and is unsigned awaits authorization.
pub(super) fn state<C, P, CL, R>(
    db: &zcash_client_sqlite::WalletDb<C, P, CL, R>,
    ext: &ExtensionTransaction<'_>,
    p: &crate::Document,
    operation: &str,
) -> Result<Value>
where
    C: std::borrow::Borrow<rusqlite::Connection>,
    P: Parameters,
{
    let mut value = super::payment::state(db, ext, p, operation)?;
    let raw = hex::decode(operation).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    let row = row(ext, &raw)?;
    let summary = db.get_pq_payment(row.payment).map_err(wallet_failure)?;
    let state = &mut value["state"];
    if let Some(missing) = state["missing"].as_array_mut() {
        for m in missing.iter_mut() {
            // The public vocabulary: an unsigned PQ operation lacks its signing authority.
            if m == "artifact" {
                *m = json!("authority");
            }
        }
    }
    if state["phase"] == "proposed" && row.exposure == 1 {
        state["phase"] = json!("awaitingAuthorization");
    }
    // An unsigned payment whose hold lapsed (or that the engine already deleted) can no
    // longer be authorized or sent: the operation is terminal, as an abandoned ordinary one
    // is. `pq.expired` says why; `pq.recoverable` whether a rewind could still revive it
    // (the engine keeps the row until its cleanup).
    let unsigned = state["steps"][0]["txid"].is_null();
    let lapsed = summary
        .as_ref()
        .is_none_or(|s| s.hold_active == Some(false));
    let expired = unsigned && lapsed && state["phase"] != "abandoned";
    if expired {
        state["phase"] = json!("abandoned");
        state["missing"] = json!([]);
    }
    // The height from which the inputs are available again: a signed payment's engine hold
    // runs through the settlement window after its expiry (a rewind can revive it).
    if let Some(expiry) = row.review["expiryHeight"].as_u64()
        && !unsigned
        && expiry != 0
    {
        state["lockExpiryHeight"] = json!(
            expiry
                .saturating_add(
                    zcash_client_sqlite::wallet::pq_transparent::PQ_TRANSPARENT_SETTLEMENT_DEPTH
                )
                .min(u64::from(u32::MAX))
        );
    }
    state["pq"] = json!({"route":row.route,"funding":row.review["funding"],
        "exposure":EXPOSURE.get(row.exposure as usize).copied().unwrap_or("unknown"),
        "restricted":row.review["restricted"].as_bool().unwrap_or(true),
        "routeKnown":row.review["routeKnown"].as_bool().unwrap_or(true),
        "expired":expired,"recoverable":expired && summary.is_some(),"engine":summary_json(summary.as_ref())});
    Ok(value)
}

/// Whether a PQ operation blocks account removal: while the engine still holds its
/// reservation (an unsigned request, or a signed transaction within its settlement window)
/// or cannot tell (unknown tip). The engine's rule decides, never an SDK confirmation count.
pub(super) fn blocks_removal<C, P, CL, R>(
    db: &zcash_client_sqlite::WalletDb<C, P, CL, R>,
    ext: &ExtensionTransaction<'_>,
    operation: &[u8],
) -> Result<bool>
where
    C: std::borrow::Borrow<rusqlite::Connection>,
    P: Parameters,
{
    // A root without its association cannot be judged: it blocks.
    let Ok(row) = row(ext, operation) else {
        return Ok(true);
    };
    Ok(db
        .get_pq_payment(row.payment)
        .map_err(wallet_failure)?
        .is_some_and(|s| s.hold_active != Some(false)))
}

fn review_commitment(ext: &ExtensionTransaction<'_>, review: &Value) -> Result<String> {
    let (parameters, genesis): (Vec<u8>, Vec<u8>) = ext.query_row(
        "SELECT parameters,genesis FROM ext_wallet_storage WHERE id=1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(super::proposal::digest(
        b"zakura-wallet-pq-review/1",
        &[&parameters, &genesis, review.to_string().as_bytes()],
    ))
}

/// What a caller sees of a PQ proposal: its immutable review, bound to this network. Never
/// the signing request.
///
/// It carries the ordinary proposal envelope's identity and fee fields (`proposalId`,
/// `reviewCommitment`, `totalFee`) and projects the reviewed effects as step outputs. Inputs
/// are the engine's selection and are not projected; a backfilled review with unknown
/// effects has no outputs (and is restricted).
fn projection(ext: &ExtensionTransaction<'_>, operation: &[u8]) -> Result<Value> {
    let mut review = stored_review(ext, operation)?;
    let request = review["requestSha256"].as_str().unwrap_or("").to_owned();
    review["proposalId"] = json!(super::proposal::digest(
        b"zakura-wallet-pq-proposal/1",
        &[hex::encode(operation).as_bytes(), request.as_bytes()],
    ));
    review["totalFee"] = review.get("fee").cloned().unwrap_or(Value::Null);
    if review["origin"] == "proposal" {
        let pool = match review["route"].as_str() {
            Some("bonsai-ironwood") => "ironwood",
            Some("bonsai-transparent") => "transparent",
            _ => "bonsai",
        };
        let mut outputs = vec![json!({"kind":"payment","accountId":null,"pool":pool,
            "address":review["recipient"]["address"],"amount":review["recipientValue"],"memo":null})];
        if review["change"]["amount"]
            .as_str()
            .is_some_and(|a| a != "0")
        {
            outputs.push(json!({"kind":"change","accountId":review["accountId"],
                "pool":review["change"]["pool"],"address":null,"amount":review["change"]["amount"],"memo":null}));
        }
        let (fee, version) = (review["fee"].clone(), review["txVersion"].clone());
        if let Some(step) = review["steps"].get_mut(0) {
            step["inputs"] = json!([]);
            step["outputs"] = Value::Array(outputs);
            step["fee"] = fee;
            step["transactionVersion"] = version;
        }
    }
    review["reviewCommitment"] = json!(review_commitment(ext, &stored_review(ext, operation)?)?);
    Ok(review)
}

/// Execution binds to what was reviewed: the engine's retained request must still be the
/// one the immutable review names, and a caller-supplied proposal identity or review
/// commitment must be this operation's.
fn check_association(
    ext: &ExtensionTransaction<'_>,
    raw: &[u8],
    input: &Value,
    request_digest: Option<[u8; 32]>,
) -> Result<()> {
    let review = stored_review(ext, raw)?;
    if review["requestSha256"].as_str() != request_digest.map(hex::encode).as_deref() {
        return Err("PCZT_ASSOCIATION_MISMATCH".into());
    }
    let projected = projection(ext, raw)?;
    for name in ["proposalId", "reviewCommitment"] {
        if let Some(v) = input.get(name)
            && *v != projected[name]
        {
            return Err("PCZT_ASSOCIATION_MISMATCH".into());
        }
    }
    Ok(())
}

/// Classifies a payment the journal does not know from its saved request: which pool funds
/// it and where it pays.
fn classify(
    request: Option<&[u8]>,
    network: zcash_protocol::consensus::NetworkType,
) -> Option<&'static str> {
    let pczt = pczt::v3::Pczt::parse_on_device(request?, network).ok()?;
    let (bonsai, transparent, ironwood) = (
        !pczt.pq_transparent().inputs().is_empty(),
        !pczt.transparent().outputs().is_empty(),
        pczt.ironwood_outputs().is_ok_and(|o| !o.is_empty()),
    );
    Some(match (bonsai, transparent, ironwood) {
        (false, _, _) => "ironwood-bonsai",
        (true, true, _) => "bonsai-transparent",
        (true, false, true) => "bonsai-ironwood",
        (true, false, false) => "bonsai-bonsai",
    })
}

/// Associates every engine PQ payment the journal does not know with a kind-1 operation,
/// before the wallet is exposed (#459 Stage 2). One transaction per engine page, so memory
/// stays bounded and an interrupted pass resumes: the payment column is unique, and each
/// page re-checks which payments are already associated. A backfilled operation has
/// unknown exposure, no idempotency key and no consent, so nothing is ever rebroadcast for
/// it automatically. A signed payment gets its source-1 step when its stored bytes are one
/// NU8 v7 transaction; otherwise it stays visible and restricted.
pub(super) fn backfill(wallet: &mut super::Wallet) -> Result<usize> {
    let network = wallet.params().network_type();
    let nu8 = u32::from(BranchId::Nu8);
    let mut after = None;
    let mut total = 0;
    loop {
        let page = wallet
            .list_pq_payments(None, after, MAX_PQ_PAYMENT_PAGE)
            .map_err(wallet_failure)?;
        let Some(last) = page.last() else { break };
        after = Some(last.id);
        let full = page.len() as u32 == MAX_PQ_PAYMENT_PAGE;
        total += wallet.transactionally_with_extension(|db, ext| -> Result<usize> {
            let mut inserted = 0;
            for s in &page {
                let known: bool = ext.query_row(
                    "SELECT EXISTS(SELECT 1 FROM ext_wallet_pq_operations WHERE payment=?1)",
                    [s.id.as_bytes()],
                    |r| r.get(0),
                )?;
                if known {
                    // Reconcile with the engine's authoritative facts: a payment signed
                    // outside the journal (an older binary) gets its source-1 step.
                    if let (Some(txid), Some(digest)) = (s.txid, s.signed_tx_digest) {
                        inserted += ext.execute(
                            "INSERT INTO ext_wallet_finalized(operation,step,artifact,txid,bytes,digest,source)
                             SELECT operation,0,NULL,?2,NULL,?3,1 FROM ext_wallet_pq_operations o WHERE payment=?1
                             AND NOT EXISTS(SELECT 1 FROM ext_wallet_finalized f WHERE f.operation=o.operation AND f.step=0)",
                            params![s.id.as_bytes(), txid.as_ref().to_vec(), digest.to_vec()],
                        )?;
                    }
                    continue;
                }
                let request = db.pq_payment_envelope(s.id).map_err(wallet_failure)?;
                // The route comes from the saved request. Without one (a historical row) only
                // the summary is public: reserved coins mean Bonsai funding, locked notes
                // Ironwood funding. Such an operation is recorded under its best-known route
                // and restricted, never left invisible.
                let classified = request
                    .as_ref()
                    .and_then(|r| classify(Some(r.expose_secret().as_slice()), network));
                let route = classified.unwrap_or(if s.reserved_outpoints == 0 && s.locked_notes > 0 {
                    "ironwood-bonsai"
                } else {
                    "bonsai-bonsai"
                });
                let funding = match (classified, s.reserved_outpoints, s.locked_notes) {
                    (Some("ironwood-bonsai"), _, _) | (None, 0, 1..) => "ironwood",
                    (Some(_), _, _) | (None, 1.., _) => "bonsai",
                    (None, _, _) => "unknown",
                };
                let mut id = [0; 32];
                getrandom::fill(&mut id).map_err(|_| Failure::from("ENTROPY_UNAVAILABLE"))?;
                let expiry = s.expiry_height.map(u32::from).unwrap_or(0);
                // The review below names no recipient, value or fee: nobody reviewed the
                // effects of an unsigned backfilled request, so it may be cancelled but never
                // authorized (signed, imported or exported).
                let restricted = classified.is_none()
                    || !s.has_envelope()
                    || !s.is_signed()
                    || s.txid.is_none();
                let review = json!({"version":1,"kind":"pq","origin":"backfill","operationId":hex::encode(id),
                    "accountId":s.account.expose_uuid().to_string(),"route":route,
                    "funding":funding,"routeKnown":classified.is_some(),"recipient":null,
                    "txVersion":super::pq_send::PQ_TX_VERSION,"pcztVersion":super::pq_send::PQ_PCZT_VERSION,
                    "branchId":nu8,"targetHeight":null,"expiryHeight":expiry,"lockExpiryHeight":expiry,
                    "requestSha256":s.envelope_digest.map(hex::encode),"restricted":restricted,
                    "steps":[{"index":0,"dependsOn":[],"expiryHeight":expiry}]});
                let revision = super::revision::read(ext)?;
                ext.execute(
                    "INSERT INTO ext_wallet_proposals(sequence,operation,account,plan,policy,revision,kind) VALUES(?1,?2,?3,NULL,?4,?5,1)",
                    params![super::proposal::next_sequence(ext)?, &id[..], s.account.expose_uuid().as_bytes(), json!({"origin":"backfill"}).to_string(), revision],
                )?;
                ext.execute(
                    "INSERT INTO ext_wallet_pq_operations(operation,payment,route,review,exposure) VALUES(?1,?2,?3,?4,2)",
                    params![&id[..], s.id.as_bytes(), route, review.to_string()],
                )?;
                if let (Some(txid), Some(digest)) = (s.txid, s.signed_tx_digest) {
                    ext.execute(
                        "INSERT INTO ext_wallet_finalized(operation,step,artifact,txid,bytes,digest,source) VALUES(?1,0,NULL,?2,NULL,?3,1)",
                        params![&id[..], txid.as_ref().to_vec(), digest.to_vec()],
                    )?;
                }
                inserted += 1;
            }
            if inserted > 0 {
                super::revision::advance(ext)?;
            }
            Ok(inserted)
        })?;
        if !full {
            break;
        }
    }
    Ok(total)
}

/// The wallet's chain tip as an index tip, for the Ironwood-only rule that binds the tip to
/// the wallet's own chain instead of requiring the sender's PQ discovery.
fn wallet_tip<D: WalletRead>(db: &D) -> Result<BlockId>
where
    Failure: From<D::Error>,
{
    let height = db
        .chain_height()
        .map_err(Failure::from)?
        .ok_or_else(|| Failure("SYNC_REQUIRED".into()))?;
    let hash = db
        .get_block_hash(height)
        .map_err(Failure::from)?
        .map(|h| h.0)
        .unwrap_or([0; 32]);
    Ok(BlockId {
        height: u32::from(height).into(),
        hash: hash.to_vec(),
    })
}

fn flag(v: &Value, name: &str) -> Result<bool> {
    match v.get(name) {
        None => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        _ => Err("INVALID_ARGUMENT".into()),
    }
}

/// `pq_propose`, or with `lookup` (`pq_lookup_intent`) only the replay of an idempotency
/// key: no revision, freshness or sync is needed, and an unknown key returns null.
fn propose(active: &mut super::Active, input: &Value, lookup: bool) -> Result<Value> {
    if lookup && input.get("idempotencyKey").is_none() {
        return Err("INVALID_ARGUMENT".into());
    }
    fields(
        input,
        &[
            "revision",
            "accountId",
            "to",
            "amount",
            "funding",
            "allowBonsaiRecipient",
            "allowTransparentRecipient",
            "confirmations",
            "maxFee",
            "idempotencyKey",
        ],
    )?;
    let p = active.wallet.params().clone();
    let parameters = active.bytes.clone();
    let account_text = string(input, "accountId")?;
    let account = super::accounts::id(input)?;
    let uuid = account.expose_uuid();
    let funding = string(input, "funding")?;
    if !matches!(funding, "ironwood" | "bonsai") {
        return Err("INVALID_ARGUMENT".into());
    }
    let to = string(input, "to")?;
    let amount_text = string(input, "amount")?;
    let amount = if amount_text == "max" {
        PaymentAmount::Max
    } else {
        PaymentAmount::Exact(super::proposal::money(input, "amount")?)
    };
    let allow_bonsai = flag(input, "allowBonsaiRecipient")?;
    let allow_transparent = flag(input, "allowTransparentRecipient")?;
    let confirmations = super::pq_history::confirmations(input)?;
    let max_fee = input
        .get("maxFee")
        .map(|_| super::proposal::money(input, "maxFee"))
        .transpose()?;
    // Canonical intent: the requested work, never the inputs, tip or engine identity. The
    // confirmations are the effective policy, so an omitted default and the same values
    // supplied explicitly are one intent.
    let effective = json!([
        confirmations.trusted().get(),
        confirmations.untrusted().get(),
        confirmations.allow_zero_conf_shielding()
    ]);
    let intent = json!([
        "pq",
        account_text,
        to,
        amount_text,
        funding,
        allow_bonsai,
        allow_transparent,
        effective,
        max_fee.map(|v| u64::from(v).to_string())
    ]);
    let policy = json!({"funding":funding,"allowBonsaiRecipient":allow_bonsai,"allowTransparentRecipient":allow_transparent,
        "confirmations":input.get("confirmations"),"maxFee":max_fee.map(|v|u64::from(v).to_string())});
    // A Bonsai-funded spend selects at the tip the account's discovery completed.
    let bonsai_tip = if funding == "bonsai" {
        match active
            .wallet
            .pq_transparent_balance(account, confirmations)
            .map_err(wallet_failure)?
        {
            PqTransparentBalanceStatus::Complete(b) => Some(b.tip),
            _ => None,
        }
    } else {
        None
    };
    active
        .wallet
        .transactionally_with_extension(|db, ext| -> Result<Value> {
            let genesis: Vec<u8> = ext.query_row(
                "SELECT genesis FROM ext_wallet_storage WHERE id=1",
                [],
                |r| r.get(0),
            )?;
            let identity = super::proposal::intent_identity(
                input,
                &parameters,
                &genesis,
                &intent.to_string(),
            )?;
            // A retry never reprices or reselects: it returns what was committed, unless the
            // operation was abandoned (terminal, as an ordinary replay is).
            if let Some(id) = super::proposal::replayed(ext, identity.as_ref(), true)? {
                super::payment::require_active(ext, &id)?;
                return projection(ext, &id);
            }
            if lookup {
                return Ok(Value::Null);
            }
            if super::revision::read(ext)? != string(input, "revision")? {
                return Err("STALE_REVISION".into());
            }
            let record = db
                .get_account(account)?
                .ok_or(Failure::from("ACCOUNT_NOT_FOUND"))?;
            let target = u32::from(db.chain_height()?.ok_or(Failure::from("SYNC_REQUIRED"))?)
                .checked_add(1)
                .ok_or(Failure::from("RESOURCE_LIMIT"))?;
            let target = BlockHeight::from_u32(target);
            let (destination, route, recipient) = resolve_with(
                &p,
                &record,
                to,
                target,
                funding,
                allow_bonsai,
                allow_transparent,
            )?;
            let (payment, quote) = if funding == "ironwood" {
                super::view_only::refuse_spend(db, account, false)?;
                let tip = wallet_tip(db)?;
                db.propose_ironwood_payment_in_tx(
                    account,
                    &tip,
                    &destination,
                    amount,
                    confirmations,
                    &FeeRule::standard(),
                    PqSenderDiscovery::IronwoodOnly,
                )
            } else {
                // The precondition discovery takes: an account with no PQ keys is
                // unsupported, never told to run the sync that refuses it (#455 I10).
                super::pq_history::bonsai_capable(db, account)?;
                let tip = bonsai_tip.clone().ok_or(Failure::from("SYNC_REQUIRED"))?;
                db.propose_pq_transparent_spend_in_tx(
                    account,
                    &tip,
                    vec![],
                    &destination,
                    amount,
                    confirmations,
                    &FeeRule::standard(),
                )
            }
            .map_err(wallet_failure)?;
            if max_fee.is_some_and(|max| quote.fee > max) {
                return Err("FEE_LIMIT_EXCEEDED".into());
            }
            let request = quote.pczt.serialize();
            let expiry = u32::from(quote.pczt.expiry_height());
            let mut id = [0; 32];
            getrandom::fill(&mut id).map_err(|_| Failure::from("ENTROPY_UNAVAILABLE"))?;
            super::revision::advance(ext)?;
            let revision = super::revision::read(ext)?;
            let review = json!({"version":1,"kind":"pq","origin":"proposal","operationId":hex::encode(id),
                "accountId":account_text,"route":route,"funding":funding,"recipient":recipient,
                "recipientValue":quote.recipient_value.into_u64().to_string(),"fee":quote.fee.into_u64().to_string(),
                "change":{"pool":funding,"amount":quote.change_value.into_u64().to_string()},
                "txVersion":super::pq_send::PQ_TX_VERSION,"pcztVersion":super::pq_send::PQ_PCZT_VERSION,
                "branchId":u32::from(BranchId::for_height(&p,target)),"targetHeight":u32::from(target),
                "expiryHeight":expiry,"lockExpiryHeight":expiry,"maxFee":max_fee.map(|v|u64::from(v).to_string()),
                "requestSha256":hex::encode(Sha256::digest(&request)),"restricted":false,"revision":revision,
                "steps":[{"index":0,"dependsOn":[],"expiryHeight":expiry}]});
            ext.execute(
                "INSERT INTO ext_wallet_proposals(sequence,operation,account,plan,policy,revision,kind) VALUES(?1,?2,?3,NULL,?4,?5,1)",
                params![super::proposal::next_sequence(ext)?, &id[..], uuid.as_bytes(), policy.to_string(), revision],
            )?;
            ext.execute(
                "INSERT INTO ext_wallet_pq_operations(operation,payment,route,review,exposure) VALUES(?1,?2,?3,?4,0)",
                params![&id[..], payment.as_bytes(), route, review.to_string()],
            )?;
            super::proposal::record_intent(ext, identity, &id)?;
            projection(ext, &id)
        })
}

/// Resolves the full original address to the engine destination of the requested funding.
/// The whole address is validated first: an address with expiry constraints is refused
/// before any receiver is extracted, as the ordinary engine refuses it, since no PQ route
/// enforces them. A payable shielded receiver is never turned into transparent delivery,
/// and transparent delivery (a Bonsai or legacy receiver) needs the caller's explicit
/// permission. The account record supplies the OVK of an Ironwood output.
fn resolve_with(
    p: &crate::Document,
    record: &impl Account,
    to: &str,
    target: BlockHeight,
    funding: &str,
    allow_bonsai: bool,
    allow_transparent: bool,
) -> Result<(Destination, &'static str, Value)> {
    use zcash_keys::address::Address;
    if to.len() > 4096 {
        return Err("INVALID_ADDRESS".into());
    }
    let address = Address::decode(p, to).ok_or(Failure::from("INVALID_ADDRESS"))?;
    if let Address::Unified(ua) = &address
        && (ua.expiry_height().is_some() || ua.expiry_time().is_some())
    {
        return Err("INVALID_ADDRESS".into());
    }
    let destination = super::pq_send::destination(p, target, to)?;
    let consent = |allowed: bool| -> Result<()> {
        if allowed {
            Ok(())
        } else {
            Err("RECIPIENT_CONSENT_REQUIRED".into())
        }
    };
    let transparent =
        |receiver: &str| json!({"address":to,"receiver":receiver,"visibility":"transparent"});
    match (funding, destination) {
        ("ironwood", Some(d @ Destination::PqTransparent(_))) => {
            consent(allow_bonsai)?;
            Ok((d, "ironwood-bonsai", transparent("bonsai")))
        }
        ("bonsai", Some(d @ Destination::PqTransparent(_))) => {
            consent(allow_bonsai)?;
            Ok((d, "bonsai-bonsai", transparent("bonsai")))
        }
        ("bonsai", Some(d @ Destination::Legacy { .. })) => {
            consent(allow_transparent)?;
            Ok((d, "bonsai-transparent", transparent("transparent")))
        }
        ("bonsai", None) => {
            let receiver = match address {
                Address::Unified(ua) => ua.orchard().copied(),
                _ => None,
            }
            .ok_or(Failure::from("UNSUPPORTED_POOL"))?;
            let ovk = record
                .ufvk()
                .and_then(|k| k.orchard())
                .map(|fvk| fvk.to_ovk(orchard::keys::Scope::External));
            Ok((
                Destination::Ironwood {
                    network: p.network_type(),
                    address: receiver,
                    ovk,
                },
                "bonsai-ironwood",
                json!({"address":to,"receiver":"ironwood","visibility":"shielded"}),
            ))
        }
        // Ironwood funding to a shielded or legacy receiver is an ordinary (v6) payment.
        _ => Err("UNSUPPORTED_ROUTE".into()),
    }
}

/// The facts a signing step starts from, read in one transaction.
struct Start {
    operation: Vec<u8>,
    row: Row,
    request: SecretVec<u8>,
    request_digest: [u8; 32],
    account: AccountUuid,
    target: BlockHeight,
}

/// A finalized result of this operation, if signing already committed.
fn signed_result(
    ext: &ExtensionTransaction<'_>,
    operation: &str,
    raw: &[u8],
) -> Result<Option<Value>> {
    let step = finalized_step(ext, operation, raw, 0)?;
    Ok((!step.is_null()).then(|| {
        json!({"operationId":operation,"txid":step["txid"],"exactBytesSha256":step["exactBytesSha256"],"revision":step["revision"]})
    }))
}

enum Begun {
    Done(Value),
    Start(Start),
}

/// Reads what signing needs: the engine's saved request, unsigned and still held.
fn start(
    active: &mut super::Active,
    operation: &str,
    raw: &[u8],
    bonsai: bool,
    input: &Value,
) -> Result<Begun> {
    active
        .wallet
        .transactionally_with_extension(|db, ext| -> Result<Begun> {
            if !super::proposal::is_pq(ext, raw)? {
                return Err("OPERATION_NOT_FOUND".into());
            }
            super::payment::require_active(ext, raw)?;
            let row = row(ext, raw)?;
            if (row.route == "ironwood-bonsai") == bonsai || restricted(&row) {
                return Err("ROLE_PRECONDITION".into());
            }
            if let Some(done) = signed_result(ext, operation, raw)? {
                return Ok(Begun::Done(done));
            }
            let summary = db
                .get_pq_payment(row.payment)
                .map_err(wallet_failure)?
                .ok_or(Failure::from("TRANSACTION_EXPIRED"))?;
            if summary.is_signed() {
                return Err("STORAGE_ERROR".into());
            }
            if summary.hold_active == Some(false) {
                return Err("TRANSACTION_EXPIRED".into());
            }
            let request = db
                .pq_payment_envelope(row.payment)
                .map_err(wallet_failure)?
                .ok_or(Failure::from("ROLE_PRECONDITION"))?;
            let request_digest = summary
                .envelope_digest
                .ok_or(Failure::from("STORAGE_ERROR"))?;
            check_association(ext, raw, input, Some(request_digest))?;
            let target = db
                .chain_height()?
                .map(|h| h + 1)
                .ok_or(Failure::from("SYNC_REQUIRED"))?;
            Ok(Begun::Start(Start {
                operation: raw.to_vec(),
                row,
                request,
                request_digest,
                account: summary.account,
                target,
            }))
        })
}

/// Commits a signed payment: the engine verifies and stores it, and the journal records the
/// source-1 step and the verified reply digest, in one transaction that first rechecks the
/// operation is still unsigned and its request unchanged since signing started.
fn commit(
    active: &mut super::Active,
    operation: &str,
    started: &Start,
    signed: &[u8],
    reply: [u8; 32],
    funding: &[Transaction],
) -> Result<Value> {
    active
        .wallet
        .transactionally_with_extension(|db, ext| -> Result<Value> {
            let raw = &started.operation;
            super::payment::require_active(ext, raw)?;
            if let Some(done) = signed_result(ext, operation, raw)? {
                // Committed meanwhile: the same reply is a replay, another is a second signing.
                let stored = row(ext, raw)?.reply;
                return if stored.as_deref() == Some(&reply[..]) {
                    Ok(done)
                } else {
                    Err("ALREADY_SIGNED".into())
                };
            }
            let summary = db
                .get_pq_payment(started.row.payment)
                .map_err(wallet_failure)?
                .ok_or(Failure::from("TRANSACTION_EXPIRED"))?;
            if summary.is_signed() || summary.envelope_digest != Some(started.request_digest) {
                return Err("STALE_PROPOSAL".into());
            }
            db.store_signed_pq_transparent_payment_in_tx(started.row.payment, signed, funding)
                .map_err(wallet_failure)?;
            let stored = db
                .get_pq_payment(started.row.payment)
                .map_err(wallet_failure)?
                .ok_or(Failure::from("STORAGE_ERROR"))?;
            let (Some(txid), Some(digest)) = (stored.txid, stored.signed_tx_digest) else {
                return Err("STORAGE_ERROR".into());
            };
            ext.execute(
                "INSERT INTO ext_wallet_finalized(operation,step,artifact,txid,bytes,digest,source) VALUES(?1,0,NULL,?2,NULL,?3,1)",
                params![raw, txid.as_ref().to_vec(), digest.to_vec()],
            )?;
            ext.execute(
                "UPDATE ext_wallet_pq_operations SET reply=?2 WHERE operation=?1",
                params![raw, reply.to_vec()],
            )?;
            super::revision::advance(ext)?;
            signed_result(ext, operation, raw)?.ok_or(Failure::from("STORAGE_ERROR"))
        })
}

/// The retained funding evidence of a Bonsai-funded payment; a missing transaction needs an
/// explicit recovery (discovery), never a silent network refetch.
fn funding(active: &mut super::Active, payment: Uuid) -> Result<Vec<Transaction>> {
    let evidence = active
        .wallet
        .pq_payment_funding(payment)
        .map_err(wallet_failure)?;
    if !evidence.missing.is_empty() {
        return Err("FUNDING_EVIDENCE_REQUIRED".into());
    }
    Ok(evidence.transactions)
}

fn with_active<T>(generation: u32, f: impl FnOnce(&mut super::Active) -> Result<T>) -> Result<T> {
    super::with_active(generation, f)
}

/// Signs an Ironwood-funded operation locally with the bound signer's spending key: IO
/// finalization, the Ironwood proof and spend authorization all happen here, and the
/// request (which holds the full viewing key) never leaves Rust. A repeated call returns
/// the committed result without proving again.
fn sign_ironwood(generation: u32, input: &Value, token: u32) -> Result<Value> {
    fields(input, &["operationId", "proposalId", "reviewCommitment"])?;
    let (operation, raw) = operation_id(input)?;
    with_active(generation, |active| {
        let started = match start(active, &operation, &raw, false, input)? {
            Begun::Done(done) => return Ok(done),
            Begun::Start(s) => s,
        };
        let p = active.wallet.params().clone();
        let parameters = active.bytes.clone();
        let (genesis, ufvk): (Vec<u8>, _) =
            active
                .wallet
                .transactionally_with_extension(|db, ext| -> Result<(Vec<u8>, _)> {
                    let genesis = ext.query_row(
                        "SELECT genesis FROM ext_wallet_storage WHERE id=1",
                        [],
                        |r| r.get(0),
                    )?;
                    let account = db
                        .get_account(started.account)?
                        .ok_or(Failure::from("ACCOUNT_NOT_FOUND"))?;
                    Ok((genesis, account.ufvk().cloned()))
                })?;
        let signed =
            super::signer::with_spending_key(token, |key, key_parameters, key_genesis| {
                if parameters != key_parameters || genesis != key_genesis {
                    return Err("NETWORK_MISMATCH".into());
                }
                if !ufvk
                    .as_ref()
                    .is_some_and(|stored| key.to_unified_full_viewing_key().subsumes_ufvk(stored))
                {
                    return Err("SIGNER_MISMATCH".into());
                }
                let mut pczt =
                    super::pq_send::import(started.request.expose_secret(), &p, started.target)?;
                if !pczt.pq_transparent().inputs().is_empty() {
                    return Err("STORAGE_ERROR".into());
                }
                pczt.finalize_io().map_err(super::pq_send::pczt_failure)?;
                pczt.prove(super::pq_send::ironwood_proving_key()?)
                    .map_err(super::pq_send::pczt_failure)?;
                let ask = orchard::keys::SpendAuthorizingKey::from(key.orchard());
                if pczt
                    .sign_ironwood(&ask)
                    .map_err(super::pq_send::pczt_failure)?
                    == 0
                {
                    return Err("SIGNER_MISMATCH".into());
                }
                Ok(pczt.serialize())
            })?;
        let reply: [u8; 32] = Sha256::digest(&signed).into();
        commit(active, &operation, &started, &signed, reply, &[])
    })
}

/// Signs a Bonsai-funded operation with a seed that exists only for this call, after
/// authenticating the reserved coins against the retained funding transactions.
fn sign_bonsai(generation: u32, input: &Value, seed: &SecretVec<u8>) -> Result<Value> {
    fields(input, &["operationId", "proposalId", "reviewCommitment"])?;
    let (operation, raw) = operation_id(input)?;
    with_active(generation, |active| {
        let started = match start(active, &operation, &raw, true, input)? {
            Begun::Done(done) => return Ok(done),
            Begun::Start(s) => s,
        };
        let funding = funding(active, started.row.payment)?;
        let p = active.wallet.params().clone();
        let mut pczt = super::pq_send::import(started.request.expose_secret(), &p, started.target)?;
        pczt.verify_spent_coins(&funding)
            .map_err(super::pq_send::pczt_failure)?;
        if super::pq_send::sign_with_seed(&mut pczt, seed, &p, started.target)? == 0 {
            return Err("SIGNER_MISMATCH".into());
        }
        let signed = pczt.serialize();
        let reply: [u8; 32] = Sha256::digest(&signed).into();
        let completed = super::pq_send::complete_ironwood(&signed, &p, started.target)?;
        commit(active, &operation, &started, &completed, reply, &funding)
    })
}

/// Imports an external signer's reply to a Bonsai-funded operation. The reply is combined
/// with the request this wallet saved, so only its signatures are taken. Replaying the same
/// reply after a lost response returns the committed result without proving again; a
/// different reply never replaces it.
fn import(active: &mut super::Active, input: &Value) -> Result<Value> {
    fields(
        input,
        &["operationId", "pczt", "proposalId", "reviewCommitment"],
    )?;
    let (operation, raw) = operation_id(input)?;
    let text = string(input, "pczt")?;
    if text.len() > 8 << 20 {
        return Err("RESOURCE_LIMIT".into());
    }
    let bytes = hex::decode(text).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    let reply: [u8; 32] = Sha256::digest(&bytes).into();
    let started = match start(active, &operation, &raw, true, input) {
        Ok(Begun::Start(s)) => s,
        Ok(Begun::Done(done)) => {
            let stored = active.wallet.transactionally_with_extension(
                |_, ext| -> Result<Option<Vec<u8>>> { Ok(row(ext, &raw)?.reply) },
            )?;
            return if stored.as_deref() == Some(&reply[..]) {
                Ok(done)
            } else {
                Err("ALREADY_SIGNED".into())
            };
        }
        Err(e) => return Err(e),
    };
    let funding = funding(active, started.row.payment)?;
    let p = active.wallet.params().clone();
    let saved = super::pq_send::import(started.request.expose_secret(), &p, started.target)?;
    let theirs = super::pq_send::import(&bytes, &p, started.target)?;
    let combined = saved
        .combine(theirs)
        // A reply whose effects differ from the saved request is not this payment's.
        .map_err(|_| Failure::from("PCZT_ASSOCIATION_MISMATCH"))?;
    combined
        .verify_spent_coins(&funding)
        .map_err(super::pq_send::pczt_failure)?;
    let completed = super::pq_send::complete_ironwood(&combined.serialize(), &p, started.target)?;
    commit(active, &operation, &started, &completed, reply, &funding)
}

/// Hands a Bonsai-funded request to an external signer. The exposure is committed before
/// the request is returned. An Ironwood-funded request carries the account's full viewing
/// key and has no reviewed external signer profile: it is refused before anything is read.
fn export(active: &mut super::Active, input: &Value) -> Result<Value> {
    fields(input, &["operationId", "proposalId", "reviewCommitment"])?;
    let (operation, raw) = operation_id(input)?;
    let p = active.wallet.params().clone();
    // The same funding evidence signing and import need: an export the wallet could never
    // complete is refused before the request leaves it.
    let payment = active
        .wallet
        .transactionally_with_extension(|_, ext| -> Result<Option<Uuid>> {
            if !super::proposal::is_pq(ext, &raw)? {
                return Ok(None);
            }
            Ok(Some(row(ext, &raw)?.payment))
        })?
        .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
    let evidence = funding(active, payment);
    active
        .wallet
        .transactionally_with_extension(|db, ext| -> Result<Value> {
            if !super::proposal::is_pq(ext, &raw)? {
                return Err("OPERATION_NOT_FOUND".into());
            }
            super::payment::require_active(ext, &raw)?;
            let row = row(ext, &raw)?;
            if row.payment != payment {
                return Err("STORAGE_ERROR".into());
            }
            if row.route == "ironwood-bonsai" {
                return Err("EXTERNAL_SIGNING_UNSUPPORTED".into());
            }
            if restricted(&row) {
                return Err("ROLE_PRECONDITION".into());
            }
            if !finalized_step(ext, &operation, &raw, 0)?.is_null() {
                return Err("ALREADY_SIGNED".into());
            }
            let request = db
                .pq_payment_envelope(row.payment)
                .map_err(wallet_failure)?
                .ok_or(Failure::from("ROLE_PRECONDITION"))?;
            let target = db
                .chain_height()?
                .map(|h| h + 1)
                .ok_or(Failure::from("SYNC_REQUIRED"))?;
            let digest: [u8; 32] = Sha256::digest(request.expose_secret()).into();
            check_association(ext, &raw, input, Some(digest))?;
            let pczt = super::pq_send::import(request.expose_secret(), &p, target)?;
            pczt.verify_spent_coins(&evidence?)
                .map_err(super::pq_send::pczt_failure)?;
            // From none or unknown: the wallet now knows this request left it.
            if ext.execute(
                "UPDATE ext_wallet_pq_operations SET exposure=1 WHERE operation=?1 AND exposure IN (0,2)",
                [&raw],
            )? > 0
            {
                super::revision::advance(ext)?;
            }
            let funding = super::pq_send_call::prevouts(&pczt);
            Ok(json!({"operationId":operation,"pczt":hex::encode(request.expose_secret()),"funding":funding,
                "txVersion":super::pq_send::PQ_TX_VERSION,"pcztVersion":super::pq_send::PQ_PCZT_VERSION,
                "coinType":p.network_type().coin_type()}))
        })
}

/// Cancels an unsigned PQ operation: the engine releases its reservation and the journal
/// records the abandonment, in one transaction. A signed payment cannot be cancelled. A
/// request that left the wallet may already carry a valid external signature, so it is
/// released only on the caller's explicit confirmation that none exists.
fn cancel(active: &mut super::Active, input: &Value) -> Result<Value> {
    fields(input, &["operationId", "confirmNoExternalSignature"])?;
    let (operation, raw) = operation_id(input)?;
    let confirmed = flag(input, "confirmNoExternalSignature")?;
    let p = active.wallet.params().clone();
    active
        .wallet
        .transactionally_with_extension(|db, ext| -> Result<Value> {
            if !super::proposal::is_pq(ext, &raw)? {
                return Err("OPERATION_NOT_FOUND".into());
            }
            if !super::payment::abandoned(ext, &raw)? {
                let row = row(ext, &raw)?;
                let summary = db.get_pq_payment(row.payment).map_err(wallet_failure)?;
                if !finalized_step(ext, &operation, &raw, 0)?.is_null()
                    || summary.as_ref().is_some_and(|s| s.is_signed())
                {
                    return Err("ALREADY_SIGNED".into());
                }
                if row.exposure != 0 && !confirmed {
                    return Err("CONFIRMATION_REQUIRED".into());
                }
                if summary.is_some() {
                    db.cancel_pq_transparent_payment_in_tx(row.payment)
                        .map_err(wallet_failure)?;
                }
                ext.execute("INSERT INTO ext_wallet_abandoned VALUES(?1)", [&raw])?;
                super::revision::advance(ext)?;
            }
            state(db, ext, &p, &operation)
        })
}

fn get(active: &mut super::Active, input: &Value) -> Result<Value> {
    fields(input, &["operationId"])?;
    let (operation, raw) = operation_id(input)?;
    let p = active.wallet.params().clone();
    active
        .wallet
        .transactionally_with_extension(|db, ext| -> Result<Value> {
            if !super::proposal::is_pq(ext, &raw)? {
                return Ok(Value::Null);
            }
            // The review alone, and the payment as the ordinary `payment_get` envelope.
            Ok(json!({"review":projection(ext,&raw)?,"payment":state(db,ext,&p,&operation)?}))
        })
}

/// The operation a legacy payment id (engine UUID) belongs to, or null. A payment made
/// before the journal knew it is associated on reopen; its broadcast then goes through
/// `pq_broadcast` with this operation id, so one journal records its attempts.
fn payment_operation(active: &mut super::Active, input: &Value) -> Result<Value> {
    fields(input, &["paymentId"])?;
    let text = string(input, "paymentId")?;
    let payment = Uuid::parse_str(text).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    active
        .wallet
        .transactionally_with_extension(|_, ext| -> Result<Value> {
            let found: Option<Vec<u8>> = ext
                .query_row(
                    "SELECT operation FROM ext_wallet_pq_operations WHERE payment=?1",
                    [payment.as_bytes()],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(match found {
                Some(raw) => json!({"operationId": hex::encode(raw)}),
                None => Value::Null,
            })
        })
}

enum Admission {
    Engine(SqliteClientError),
    Fail(Failure),
}
impl From<SqliteClientError> for Admission {
    fn from(e: SqliteClientError) -> Self {
        Self::Engine(e)
    }
}
impl From<rusqlite::Error> for Admission {
    fn from(e: rusqlite::Error) -> Self {
        Self::Fail(e.into())
    }
}
impl From<Failure> for Admission {
    fn from(e: Failure) -> Self {
        Self::Fail(e)
    }
}

type Answers = Vec<super::payment::Answer>;

/// Dispatches a signed PQ operation. The shared submission checks (observation, consent,
/// retry budget, expiry, branch) run first against the journal without writing; then the
/// engine's broadcast admission gathers fresh index evidence and, in its final
/// transaction, revalidates the payment, funding and anchor, records the spend, and runs
/// the same submission checks again to record the attempt STARTED. The host receives the
/// engine's exact bytes only after that commit, and only if their txid and digest are the
/// finalized step's. Nothing is ever re-signed or re-proved.
fn broadcast(active: &mut super::Active, input: &Value) -> Result<Value> {
    fields(
        input,
        &[
            "operationId",
            "stepIndex",
            "sourceId",
            "routeBinding",
            "mode",
            "origin",
            "wallTimeMs",
            "monotonicElapsedMs",
            "observationSequence",
            "policy",
            "maximum",
            "replies",
        ],
    )?;
    let (operation, raw) = operation_id(input)?;
    let maximum = input["maximum"]
        .as_u64()
        .ok_or(Failure::from("INVALID_ARGUMENT"))?;
    let p = active.wallet.params().clone();
    let mut submission = input.clone();
    if let Some(o) = submission.as_object_mut() {
        o.remove("replies");
    }
    enum Pre {
        Checked(Value, Answers, Uuid, String),
        Fail(Failure),
    }
    impl From<rusqlite::Error> for Pre {
        fn from(e: rusqlite::Error) -> Self {
            Self::Fail(e.into())
        }
    }
    impl From<Failure> for Pre {
        fn from(e: Failure) -> Self {
            Self::Fail(e)
        }
    }
    // The preflight always rolls back: it decides, the admission transaction records.
    let preflight =
        active
            .wallet
            .transactionally_with_extension(|db, ext| -> std::result::Result<(), Pre> {
                if !super::proposal::is_pq(ext, &raw)? {
                    return Err(Failure::from("OPERATION_NOT_FOUND").into());
                }
                super::payment::require_active(ext, &raw)?;
                let row = row(ext, &raw)?;
                let recording = super::payment::Recording {
                    db: &*db,
                    answers: Default::default(),
                };
                let out = super::payment::begin(&recording, ext, &p, &submission, &operation)?;
                Err(Pre::Checked(
                    out,
                    recording.answers.into_inner(),
                    row.payment,
                    row.route,
                ))
            });
    let (out, answers, payment, route) = match preflight {
        Err(Pre::Checked(out, answers, payment, route)) => (out, answers, payment, route),
        Err(Pre::Fail(e)) => return Err(e),
        Ok(()) => return Err("INTERNAL".into()),
    };
    if out.is_null() {
        return Ok(Value::Null);
    }
    let discovery = if route == "ironwood-bonsai" {
        PqSenderDiscovery::IronwoodOnly
    } else {
        PqSenderDiscovery::Complete
    };
    let mut index = super::pq_history::Replay::new(super::pq_history::replies(input)?);
    let result = super::pq_history::run(
        active
            .wallet
            .pq_transparent_payment_for_broadcast_with_extension(
                payment,
                &mut index,
                discovery,
                |ext, admission| -> std::result::Result<Value, Admission> {
                    // The caller's size bound applies to the exact bytes the engine would
                    // release, before any attempt is recorded.
                    if admission.tx_len as u64 > maximum {
                        return Err(Failure::from("RESOURCE_LIMIT").into());
                    }
                    let step = finalized_step(ext, &operation, &raw, 0)?;
                    if step["txid"] != json!(admission.txid.to_string())
                        || step["exactBytesSha256"] != json!(hex::encode(admission.tx_digest))
                    {
                        return Err(Failure::from("STORAGE_ERROR").into());
                    }
                    let replay = super::payment::Replaying(std::cell::RefCell::new(answers.into()));
                    let out = super::payment::begin(&replay, ext, &p, &submission, &operation)?;
                    if out.is_null() {
                        return Err(Failure::from("RECOVERY_REQUIRED").into());
                    }
                    Ok(out)
                },
            ),
    )?;
    let misses = index.misses.borrow();
    match result {
        Ok((bytes, out)) => Ok(
            json!({"status":"ready","attemptId":out["attemptId"],"txid":out["txid"],"bytes":hex::encode(bytes)}),
        ),
        Err(_) if !misses.is_empty() => Ok(json!({"status":"needs",
            "requests":misses.iter().map(super::pq_history::Request::json).collect::<Vec<_>>()})),
        Err(Admission::Fail(e)) => Err(e),
        Err(Admission::Engine(SqliteClientError::PqTransparent(
            zcash_client_sqlite::error::PqTransparentWalletError::Index(status),
        ))) => Err(super::pq_history::status_failure(&status)),
        Err(Admission::Engine(e)) => Err(wallet_failure(e)),
    }
}

fn parse(input: &str) -> Result<Value> {
    if input.len() > 16 << 20 {
        return Err("RESOURCE_LIMIT".into());
    }
    serde_json::from_str(input).map_err(|_| Failure::from("INVALID_ARGUMENT"))
}

/// `pq_operation_call(generation, op, input)`: `pq_propose`, `pq_get`, `pq_export`,
/// `pq_import`, `pq_cancel` or `pq_broadcast`.
pub fn pq_operation_call(
    generation: u32,
    op: &str,
    input: &str,
) -> std::result::Result<String, String> {
    (|| -> Result<Value> {
        let input = parse(input)?;
        with_active(generation, |active| match op {
            "pq_propose" => propose(active, &input, false),
            "pq_lookup_intent" => propose(active, &input, true),
            "pq_get" => get(active, &input),
            "pq_payment_operation" => payment_operation(active, &input),
            "pq_export" => export(active, &input),
            "pq_import" => import(active, &input),
            "pq_cancel" => cancel(active, &input),
            "pq_broadcast" => broadcast(active, &input),
            _ => Err("INVALID_ARGUMENT".into()),
        })
    })()
    .map(|v| v.to_string())
    .map_err(|e| e.0)
}

/// The legacy `pq_send_*` commands on a payment the journal knows (#459). The journal is the
/// one lifecycle: signing, import, export and cancel run as the operation's commands (so the
/// finalized step, reply, exposure and abandonment are recorded), and a broadcast must go
/// through `pq_broadcast`, which records the attempt. `Ok(None)`: the payment is not
/// associated, and the legacy command runs as before (backfill associates it on reopen).
pub(super) fn legacy(
    generation: u32,
    op: &str,
    v: &Value,
    seed: Option<&SecretVec<u8>>,
) -> Result<Option<Value>> {
    let Some(payment) = v
        .get("paymentId")
        .and_then(Value::as_str)
        .and_then(|t| Uuid::parse_str(t).ok())
    else {
        return Ok(None);
    };
    let found = with_active(generation, |active| {
        active
            .wallet
            .transactionally_with_extension(|_, ext| -> Result<Option<Vec<u8>>> {
                Ok(ext
                    .query_row(
                        "SELECT operation FROM ext_wallet_pq_operations WHERE payment=?1",
                        [payment.as_bytes()],
                        |r| r.get(0),
                    )
                    .optional()?)
            })
    })?;
    let Some(raw) = found else { return Ok(None) };
    let operation = hex::encode(raw);
    let input = json!({ "operationId": operation });
    let id = payment.to_string();
    Ok(Some(match op {
        "sign" => {
            fields(v, &["paymentId", "funding"])?;
            let seed = seed.ok_or(Failure::from("INVALID_ARGUMENT"))?;
            sign_bonsai(generation, &input, seed)?;
            json!({ "paymentId": id, "status": "signed" })
        }
        "import" => {
            fields(v, &["paymentId", "pczt", "funding"])?;
            let input = json!({ "operationId": operation, "pczt": v["pczt"] });
            with_active(generation, |active| import(active, &input))?;
            json!({ "paymentId": id, "status": "signed" })
        }
        "export" => {
            fields(v, &["paymentId"])?;
            let out = with_active(generation, |active| export(active, &input))?;
            json!({ "paymentId": id, "pczt": out["pczt"], "funding": out["funding"] })
        }
        "cancel" => {
            fields(v, &["paymentId", "confirmNoExternalSignature"])?;
            // An exported request is released only on the caller's own confirmation, as
            // `operations.abandon` requires (#455 I12).
            let confirmed = flag(v, "confirmNoExternalSignature")?;
            let input =
                json!({ "operationId": operation, "confirmNoExternalSignature": confirmed });
            with_active(generation, |active| cancel(active, &input))?;
            json!({ "cancelled": true })
        }
        "broadcast" => return Err("ROLE_PRECONDITION".into()),
        _ => return Err("INVALID_ARGUMENT".into()),
    }))
}

/// Signs an Ironwood-funded PQ operation with the bound signer `token`'s spending key.
pub fn pq_operation_sign(
    generation: u32,
    input: &str,
    token: u32,
) -> std::result::Result<String, String> {
    parse(input)
        .and_then(|v| sign_ironwood(generation, &v, token))
        .map(|v| v.to_string())
        .map_err(|e| e.0)
}

/// Signs a Bonsai-funded PQ operation with a seed derived for this call only.
pub fn pq_operation_sign_bonsai(
    generation: u32,
    input: &str,
    mnemonic: Vec<u8>,
    passphrase: Vec<u8>,
) -> std::result::Result<String, String> {
    let (mnemonic, passphrase) = (SecretVec::new(mnemonic), SecretVec::new(passphrase));
    super::pq_address::seed_from_mnemonic(mnemonic, passphrase)
        .and_then(|seed| parse(input).and_then(|v| sign_bonsai(generation, &v, &seed)))
        .map(|v| v.to_string())
        .map_err(|e| e.0)
}
