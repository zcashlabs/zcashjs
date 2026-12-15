//! Retained native proposals and their native input locks, before construction/signing.
//! Effective policy and shielding defaults are supplied by the host; selection stays native.
use super::accounts::{Failure, Result, fields, height, string};
use prost::Message;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use zcash_client_backend::{
    data_api::{
        WalletRead,
        locking::{LockOwner, LockRequest},
        wallet::{
            ConfirmationsPolicy,
            input_selection::{GreedyInputSelector, SpendPolicy, TransparentSpendPolicy},
            propose_shielding, propose_transfer,
        },
    },
    fees::{DustOutputPolicy, StandardFeeRule, standard::SingleOutputChangeStrategy},
    proto::proposal as wire,
};
use zcash_protocol::{
    ShieldedPool,
    consensus::{BranchId, NetworkUpgrade, Parameters},
    value::Zatoshis,
};

pub(super) const TABLE: &str = "ext_wallet_proposals";

pub(super) const INTENTS: &str = "ext_wallet_proposal_intents";
pub(super) const INTENTS_SQL: &str = "CREATE TABLE ext_wallet_proposal_intents(key TEXT PRIMARY KEY NOT NULL CHECK(length(key)=64),intent TEXT NOT NULL CHECK(length(intent)=64),operation BLOB NOT NULL UNIQUE REFERENCES ext_wallet_proposals(operation) CHECK(typeof(operation)='blob' AND length(operation)=32))";

pub(super) fn initialize(conn: &mut Connection) -> std::result::Result<(), String> {
    let exists = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
            [TABLE],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|_| "STORAGE_INIT_FAILED")?;
    if !exists {
        super::operations::create_v1(conn, TABLE)?;
    }
    let exists = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
            [INTENTS],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|_| "STORAGE_INIT_FAILED")?;
    if !exists {
        conn.execute_batch(INTENTS_SQL)
            .map_err(|_| "STORAGE_INIT_FAILED")?;
    }
    Ok(())
}
// Each component has an explicit little-endian length; domains version both bindings.
pub(super) fn digest(domain: &[u8], parts: &[&[u8]]) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for part in std::iter::once(domain).chain(parts.iter().copied()) {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    hex::encode(hash.finalize())
}
/// A retained proposal as stored. The one loader every command uses, so each applies
/// the same size and step limits (#124).
pub(super) struct Stored {
    pub(super) encoded: Vec<u8>,
    pub(super) wire: wire::Proposal,
    pub(super) policy: Value,
    pub(super) account: uuid::Uuid,
    pub(super) revision: String,
}

/// Whether `operation` is a post-quantum (kind 1) root, which ordinary commands refuse.
pub(super) fn is_pq(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    operation: &[u8],
) -> Result<bool> {
    Ok(ext.query_row(
        "SELECT EXISTS(SELECT 1 FROM ext_wallet_proposals WHERE operation=?1 AND kind=1)",
        [operation],
        |r| r.get(0),
    )?)
}
/// Refuses a post-quantum root in an ordinary command, before any lifecycle check, so it is
/// never reported as anything but not found (#459).
pub(super) fn require_ordinary(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    operation: &[u8],
) -> Result<()> {
    if is_pq(ext, operation)? {
        return Err("OPERATION_NOT_FOUND".into());
    }
    Ok(())
}
/// The active (not abandoned) ordinary proposal for an ordinary command, or the failure it
/// reports: the shared entry of construction and signing commands.
pub(super) fn load_active(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    operation: &[u8],
) -> Result<Stored> {
    require_ordinary(ext, operation)?;
    super::payment::require_active(ext, operation)?;
    load(ext, operation)?.ok_or(Failure::from("OPERATION_NOT_FOUND"))
}
/// The ordinary proposal retained for `operation`, or `None` if there is none. A
/// post-quantum operation (kind 1) has no ordinary plan and is never returned (#459).
pub(super) fn load(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    operation: &[u8],
) -> Result<Option<Stored>> {
    let row = ext
        .query_row(
            "SELECT CASE WHEN length(plan)<=2097152 THEN plan END,CASE WHEN length(policy)<=16384 THEN policy END,account,revision FROM ext_wallet_proposals WHERE operation=?1 AND kind=0",
            [operation],
            |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, String>(1)?, r.get::<_, uuid::Uuid>(2)?, r.get::<_, String>(3)?)),
        )
        .optional()?;
    let Some((encoded, policy, account, revision)) = row else {
        return Ok(None);
    };
    let wire = wire::Proposal::decode(&encoded[..]).map_err(|_| Failure::from("STORAGE_ERROR"))?;
    if wire.steps.is_empty() || wire.steps.len() > 16 {
        return Err("RESOURCE_LIMIT".into());
    }
    let policy = serde_json::from_str(&policy).map_err(|_| Failure::from("STORAGE_ERROR"))?;
    Ok(Some(Stored {
        encoded,
        wire,
        policy,
        account,
        revision,
    }))
}

impl Stored {
    /// The review for `operation`, bound to the proposal bytes, network and policy. An
    /// operation that predates a preset rebind keeps the review it was given: its branch and
    /// commitment stay those of the document it was reviewed under (#482).
    pub(super) fn bound_review(
        &self,
        ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
        p: &crate::Document,
        parameters: &[u8],
        operation: &str,
    ) -> Result<Value> {
        let genesis: Vec<u8> = ext.query_row(
            "SELECT genesis FROM ext_wallet_storage WHERE id=1",
            [],
            |r| r.get(0),
        )?;
        let raw = hex::decode(operation).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
        let reviewed = super::operations::reviewed_document(ext, &raw)?;
        let (p, parameters) = match &reviewed {
            Some((bytes, document)) => (document, bytes.as_slice()),
            None => (p, parameters),
        };
        let review = review(
            &self.wire,
            p,
            &self.account.to_string(),
            operation,
            &self.policy,
            &self.revision,
        )?;
        let mut review = bind_review(review, &self.encoded, parameters, &genesis, &self.policy);
        // The host validates the reviewed branch against the schedule it was reviewed under,
        // which only this operation's own rebind record names (#482).
        if let Some((bytes, _)) = &reviewed {
            review["reviewedUnder"] = json!({
                "parametersFormat": super::schema::preset_format(bytes),
                "parameters": std::str::from_utf8(bytes).map_err(|_| Failure::from("STORAGE_ERROR"))?,
            });
        }
        Ok(review)
    }
}

pub(super) fn bind_review(
    mut review: Value,
    encoded: &[u8],
    parameters: &[u8],
    genesis: &[u8],
    policy: &Value,
) -> Value {
    let proposal = digest(
        b"zakura-wallet-proposal/1",
        &[review["operationId"].as_str().unwrap().as_bytes(), encoded],
    );
    // Fixed-order arrays avoid depending on request object key order. All values
    // are validated native projection/policy fields, not caller review data.
    let policy = json!([
        policy["spendPools"],
        policy["transparent"],
        policy["changePool"],
        policy["feeRule"],
        policy["confirmations"]["trusted"],
        policy["confirmations"]["untrusted"],
        policy["confirmations"]["allowZeroConfirmationShielding"],
        policy["expiry"]["kind"],
        policy["expiry"]["blocks"],
        policy["lockExpiryBlocks"]
    ])
    .to_string();
    let commitment = digest(
        b"zakura-wallet-review/1",
        &[
            proposal.as_bytes(),
            parameters,
            genesis,
            review["accountId"].as_str().unwrap().as_bytes(),
            review["revision"].as_str().unwrap().as_bytes(),
            policy.as_bytes(),
        ],
    );
    // The exact stored protobuf plus policy/context binds every projected effect,
    // including native input references and unresolved internal-output constraints.
    review["proposalId"] = json!(proposal);
    review["reviewCommitment"] = json!(commitment);
    review
}
fn pool(value: &str) -> Result<ShieldedPool> {
    match value {
        "sapling" => Ok(ShieldedPool::Sapling),
        "ironwood" => Ok(ShieldedPool::Ironwood),
        _ => Err("INVALID_ARGUMENT".into()),
    }
}
pub(super) fn money(value: &Value, name: &str) -> Result<Zatoshis> {
    let text = string(value, name)?;
    let n = text
        .parse::<u64>()
        .map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    if n.to_string() != text {
        return Err("INVALID_ARGUMENT".into());
    }
    Zatoshis::from_u64(n).map_err(|_| "INVALID_ARGUMENT".into())
}
fn pool_name(pool: i32) -> Result<&'static str> {
    match pool {
        1 => Ok("transparent"),
        2 => Ok("sapling"),
        4 => Ok("ironwood"),
        _ => Err("UNSUPPORTED_POOL".into()),
    }
}
pub(super) fn review(
    plan: &wire::Proposal,
    p: &crate::Document,
    account: &str,
    id: &str,
    policy: &Value,
    revision: &str,
) -> Result<Value> {
    let target = plan.min_target_height;
    let expiry = policy
        .get("expiry")
        .ok_or(Failure::from("INVALID_ARGUMENT"))?;
    fields(expiry, &["kind", "blocks"])?;
    let expiry_height = match string(expiry, "kind")? {
        "disabled" if expiry.get("blocks").is_none() => 0,
        "offset" => target
            .checked_add(height(expiry, "blocks")?)
            .ok_or(Failure::from("INVALID_ARGUMENT"))?,
        _ => return Err("INVALID_ARGUMENT".into()),
    };
    let lock_expiry = target
        .checked_add(height(policy, "lockExpiryBlocks")?)
        .ok_or(Failure::from("INVALID_ARGUMENT"))?;
    let total = plan
        .steps
        .iter()
        .try_fold(0u64, |sum, step| {
            sum.checked_add(step.balance.as_ref()?.fee_required)
        })
        .ok_or(Failure::from("BACKEND_ERROR"))?;
    Ok(
        json!({"operationId":id,"accountId":account,"revision":revision,"targetHeight":target,"branchId":u32::from(BranchId::for_height(p,target.into())),"expiryHeight":expiry_height,"lockExpiryHeight":lock_expiry,"totalFee":total.to_string(),"steps":project(plan,account,expiry_height)?}),
    )
}
/// ZIP 219 (NU8 onward): each step's Sapling value balance must be nonnegative, so Sapling
/// outputs (payments and change) may not exceed Sapling inputs. Sapling->Sapling transfers
/// and withdrawals out of Sapling stay allowed. Takes projected steps from `project`.
fn refuse_sapling_deposit(steps: &[Value]) -> Result<()> {
    let sum = |items: &Value| -> Result<u128> {
        items
            .as_array()
            .ok_or(Failure::from("BACKEND_ERROR"))?
            .iter()
            .filter(|item| item["pool"] == "sapling")
            .try_fold(0u128, |total, item| {
                let value = item
                    .get("value")
                    .or_else(|| item.get("amount"))
                    .and_then(Value::as_str)
                    .and_then(|v| v.parse::<u64>().ok())
                    .ok_or(Failure::from("BACKEND_ERROR"))?;
                Ok(total + u128::from(value))
            })
    };
    for step in steps {
        if sum(&step["outputs"])? > sum(&step["inputs"])? {
            return Err("UNSUPPORTED_POOL".into());
        }
    }
    Ok(())
}
#[allow(deprecated)]
fn project(plan: &wire::Proposal, account: &str, expiry: u32) -> Result<Vec<Value>> {
    let mut result: Vec<Value> = Vec::new();
    let mut payment_indices = Vec::new();
    for (index, step) in plan.steps.iter().enumerate() {
        let request =
            zcash_client_backend::zip321::TransactionRequest::from_uri(&step.transaction_request)
                .map_err(|_| Failure::from("BACKEND_ERROR"))?;
        let mut outputs = Vec::new();
        let mut indices = Vec::new();
        for (&payment_index, payment) in request.payments() {
            let pool = step
                .payment_output_pools
                .iter()
                .find(|v| v.payment_index as usize == payment_index)
                .ok_or(Failure::from("BACKEND_ERROR"))?;
            outputs.push(json!({"kind":"payment","accountId":null,"pool":pool_name(pool.value_pool)?,"address":payment.recipient_address().encode(),"amount":u64::from(payment.amount().ok_or(Failure::from("BACKEND_ERROR"))?).to_string(),"memo":payment.memo().map(|m|hex::encode(m.as_array())),"label":payment.label(),"message":payment.message()}));
            indices.push(payment_index);
        }
        let balance = step
            .balance
            .as_ref()
            .ok_or(Failure::from("BACKEND_ERROR"))?;
        for change in &balance.proposed_change {
            outputs.push(json!({"kind":if change.is_ephemeral{"step-funding"}else{"change"},"accountId":account,"pool":pool_name(change.value_pool)?,"address":null,"amount":change.value.to_string(),"memo":change.memo.as_ref().map(|m|hex::encode(&m.value))}));
        }
        if outputs.len() > 256 || step.inputs.len() > 256 {
            return Err("RESOURCE_LIMIT".into());
        }
        let mut inputs = Vec::new();
        let mut dependencies = std::collections::BTreeSet::new();
        for input in &step.inputs {
            use wire::proposed_input::Value::*;
            let (source, pool, value) =
                match input.value.as_ref().ok_or(Failure::from("BACKEND_ERROR"))? {
                    ReceivedOutput(r) => {
                        let mut hash = r.txid.clone();
                        if hash.len() != 32 {
                            return Err("BACKEND_ERROR".into());
                        }
                        hash.reverse();
                        (
                            json!({"kind":"output","txid":hex::encode(hash),"outputIndex":r.index}),
                            pool_name(r.value_pool)?,
                            r.value.to_string(),
                        )
                    }
                    other => {
                        let (prior, output) = match other {
                            PriorStepOutput(r) => {
                                let indices: &Vec<usize> = payment_indices
                                    .get(r.step_index as usize)
                                    .ok_or(Failure::from("BACKEND_ERROR"))?;
                                (
                                    r.step_index,
                                    indices
                                        .iter()
                                        .position(|i| *i == r.payment_index as usize)
                                        .ok_or(Failure::from("BACKEND_ERROR"))?,
                                )
                            }
                            PriorStepChange(r) => (
                                r.step_index,
                                payment_indices
                                    .get(r.step_index as usize)
                                    .ok_or(Failure::from("BACKEND_ERROR"))?
                                    .len()
                                    + r.change_index as usize,
                            ),
                            _ => unreachable!(),
                        };
                        let prior_output: &Value = &result
                            .get(prior as usize)
                            .ok_or(Failure::from("BACKEND_ERROR"))?["outputs"][output];
                        let pool = match prior_output["pool"].as_str() {
                            Some("transparent") => "transparent",
                            Some("sapling") => "sapling",
                            Some("ironwood") => "ironwood",
                            _ => return Err("BACKEND_ERROR".into()),
                        };
                        let value = prior_output["amount"]
                            .as_str()
                            .ok_or(Failure::from("BACKEND_ERROR"))?
                            .to_string();
                        dependencies.insert(prior);
                        (
                            json!({"kind":"prior-step","stepIndex":prior,"outputIndex":output}),
                            pool,
                            value,
                        )
                    }
                };
            inputs.push(json!({"accountId":account,"source":source,"pool":pool,"value":value}));
        }
        // The native protobuf stores the complete header, including the overwintered bit.
        result.push(json!({"index":index,"dependsOn":dependencies,"transactionVersion":plan.proposed_version.ok_or(Failure::from("BACKEND_ERROR"))? & 0x7fff_ffff,"expiryHeight":expiry,"inputs":inputs,"outputs":outputs,"fee":balance.fee_required.to_string()}));
        payment_indices.push(indices);
    }
    Ok(result)
}
// ZIP-321 is ABNF, whose literals are case-insensitive (`ZCASH:`, `AMOUNT=`, `REQ-x=`);
// the pinned parser matches only lower case. Other parameter names, addresses and values keep their case.
// ZIP-321's `otherparam` also allows an optional flag without `=`, which the pinned parser
// rejects; such a flag is the same request as `flag=`. Payment fields and `req-` parameters
// stay bare so the parser still rejects them.
fn normalize_uri(uri: &str) -> String {
    let Some((scheme, rest)) = uri.get(..6).zip(uri.get(6..)) else {
        return uri.into();
    };
    let (address, query) = rest
        .split_once('?')
        .map_or((rest, None), |(a, q)| (a, Some(q)));
    let literal = |lower: &str| {
        lower.starts_with("req-")
            || ["address", "amount", "memo", "label", "message"]
                .contains(&lower.split('.').next().unwrap_or_default())
    };
    let name = |n: &str| {
        let lower = n.to_ascii_lowercase();
        if literal(&lower) { lower } else { n.into() }
    };
    let flag = |p: &str| {
        if literal(&p.to_ascii_lowercase()) {
            name(p)
        } else {
            format!("{p}=")
        }
    };
    let query = query.map_or(String::new(), |q| {
        format!(
            "?{}",
            q.split('&')
                .map(|p| p
                    .split_once('=')
                    .map_or_else(|| flag(p), |(n, v)| format!("{}={v}", name(n))))
                .collect::<Vec<_>>()
                .join("&")
        )
    });
    format!("{}{address}{query}", scheme.to_ascii_lowercase())
}
/// Parses a ZIP-321 URI with the pinned backend codec after [`normalize_uri`].
#[allow(deprecated)]
pub(crate) fn parse_uri(
    uri: &str,
) -> std::result::Result<
    zcash_client_backend::zip321::TransactionRequest,
    zcash_client_backend::zip321::Zip321Error,
> {
    zcash_client_backend::zip321::TransactionRequest::from_uri(&normalize_uri(uri))
}
/// A ZIP-321 request whose payments are all for this network; amounts may be absent.
#[allow(deprecated)]
fn payment_request(
    uri: &str,
    p: &crate::Document,
) -> Result<zcash_client_backend::zip321::TransactionRequest> {
    if uri.len() > 8192 {
        return Err("RESOURCE_LIMIT".into());
    }
    let request = parse_uri(uri).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    if request.payments().is_empty() || request.payments().len() > 16 {
        return Err("RESOURCE_LIMIT".into());
    }
    for payment in request.payments().values() {
        zcash_keys::address::Address::try_from_zcash_address(
            p,
            payment.recipient_address().clone(),
        )
        .map_err(|_| Failure::from("NETWORK_MISMATCH"))?;
        if payment.amount() == Some(Zatoshis::ZERO) {
            return Err("INVALID_ARGUMENT".into());
        }
    }
    Ok(request)
}
#[allow(deprecated)] // Reuse the pinned backend's ZIP321 types; no second request codec.
fn payments(
    input: &Value,
    p: &crate::Document,
) -> Result<zcash_client_backend::zip321::TransactionRequest> {
    use zcash_client_backend::zip321::{Payment, TransactionRequest};
    // ZIP-321 payment request URI; `amounts` fills in, by payment index, exactly the payments without one.
    if let Some(Value::String(uri)) = input.get("payments") {
        let request = payment_request(uri, p)?;
        let empty = serde_json::Map::new();
        let amounts = match input.get("amounts") {
            None => &empty,
            Some(Value::Object(m)) => m,
            _ => return Err("INVALID_ARGUMENT".into()),
        };
        if amounts.len()
            != request
                .payments()
                .values()
                .filter(|p| p.amount().is_none())
                .count()
        {
            return Err("INVALID_ARGUMENT".into());
        }
        let mut filled = std::collections::BTreeMap::new();
        for (&index, payment) in request.payments() {
            let amount = match payment.amount() {
                Some(amount) => amount,
                None => money(&input["amounts"], &index.to_string())?,
            };
            if amount == Zatoshis::ZERO {
                return Err("INVALID_ARGUMENT".into());
            }
            filled.insert(
                index,
                Payment::new(
                    payment.recipient_address().clone(),
                    Some(amount),
                    payment.memo().cloned(),
                    payment.label().cloned(),
                    payment.message().cloned(),
                    payment.other_params().to_vec(),
                )
                .map_err(|_| Failure::from("INVALID_ARGUMENT"))?,
            );
        }
        return TransactionRequest::from_indexed(filled).map_err(|_| "INVALID_ARGUMENT".into());
    }
    if input.get("amounts").is_some() {
        return Err("INVALID_ARGUMENT".into());
    }
    let list = input
        .get("payments")
        .and_then(Value::as_array)
        .ok_or(Failure::from("INVALID_ARGUMENT"))?;
    if list.is_empty() || list.len() > 16 {
        return Err("RESOURCE_LIMIT".into());
    }
    let mut payments = Vec::new();
    for v in list {
        fields(v, &["to", "amount", "memo"])?;
        let address = string(v, "to")?;
        if address.len() > 2048 {
            return Err("RESOURCE_LIMIT".into());
        }
        let parsed = zcash_address::ZcashAddress::try_from_encoded(address)
            .map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
        zcash_keys::address::Address::try_from_zcash_address(p, parsed.clone())
            .map_err(|_| Failure::from("NETWORK_MISMATCH"))?;
        let amount = money(v, "amount")?;
        if amount == Zatoshis::ZERO {
            return Err("INVALID_ARGUMENT".into());
        }
        let memo = match v.get("memo") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                if s.len() > 1024 {
                    return Err("RESOURCE_LIMIT".into());
                }
                let bytes = hex::decode(s).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
                if hex::encode(&bytes) != *s {
                    return Err("INVALID_ARGUMENT".into());
                }
                Some(
                    zcash_protocol::memo::MemoBytes::from_bytes(&bytes)
                        .map_err(|_| Failure::from("INVALID_ARGUMENT"))?,
                )
            }
            _ => return Err("INVALID_ARGUMENT".into()),
        };
        payments.push(
            Payment::new(parsed, Some(amount), memo, None, None, vec![])
                .map_err(|_| Failure::from("INVALID_ARGUMENT"))?,
        );
    }
    TransactionRequest::new(payments).map_err(|_| "INVALID_ARGUMENT".into())
}

fn execute(generation: u32, operation: &str, input: &Value) -> Result<Value> {
    fields(
        input,
        match operation {
            "proposal_create" | "proposal_lookup_intent" => &[
                "revision",
                "accountId",
                "payments",
                "amounts",
                "policy",
                "maxFee",
                "kind",
                "threshold",
                "fromAddresses",
                "idempotencyKey",
            ][..],
            "proposal_get" => &["operationId"],
            "proposal_list" => &["afterSequence", "highWater", "limit"],
            "payment_request_parse" => &["uri"],
            _ => return Err("INVALID_ARGUMENT".into()),
        },
    )?;
    super::DOMAIN.with(|domain|{
        let mut domain=domain.try_borrow_mut().map_err(|_|Failure::from("STORAGE_BUSY"))?;
        if domain.failed.is_some(){return Err("STORAGE_ERROR".into());}
        let active=domain.active.iter_mut().find(|a|a.generation==generation).ok_or(Failure::from("STALE_HANDLE"))?;
        let p=active.wallet.params().clone();
        if operation=="payment_request_parse" {
            let request=payment_request(string(input,"uri")?,&p)?;
            return Ok(json!({"payments":request.payments().iter().map(|(index,payment)|json!({"index":index.to_string(),"address":payment.recipient_address().encode(),
                "amount":payment.amount().map(|a|u64::from(a).to_string()),"memo":payment.memo().map(|m|hex::encode(m.as_array())),
                "label":payment.label(),"message":payment.message()})).collect::<Vec<_>>()}));
        }
        let parameters=active.bytes.clone();
        active.wallet.transactionally_with_extension(|db,ext|->Result<Value>{
            if operation=="proposal_list" {
                let sequence=|name:&str|->Result<i64>{let s=string(input,name)?;let n=s.parse::<i64>().map_err(|_|Failure::from("INVALID_ARGUMENT"))?;if n<0||n.to_string()!=s{return Err("INVALID_ARGUMENT".into());}Ok(n)};
                let after=sequence("afterSequence")?;
                let high=if input.get("highWater").is_none(){ext.query_row("SELECT COALESCE(MAX(sequence),0) FROM ext_wallet_proposals",[],|r|r.get::<_,i64>(0))?}else{sequence("highWater")?};
                let limit=height(input,"limit")?;
                if limit==0||limit>200||after>high{return Err("INVALID_ARGUMENT".into());}
                let rows:String=ext.query_row("SELECT json_group_array(json_object('sequence',CAST(sequence AS TEXT),'operationId',lower(hex(operation)))) FROM (SELECT sequence,operation FROM ext_wallet_proposals WHERE sequence>?1 AND sequence<=?2 AND kind=0 ORDER BY sequence LIMIT ?3)",rusqlite::params![after,high,limit],|r|r.get(0))?;
                return Ok(json!({"highWater":high.to_string(),"items":serde_json::from_str::<Value>(&rows).map_err(|_|Failure::from("STORAGE_ERROR"))?}));
            }
            if operation=="proposal_get" {
                let id=string(input,"operationId")?;
                let bytes=hex::decode(id).map_err(|_|Failure::from("INVALID_ARGUMENT"))?;
                if bytes.len()!=32||hex::encode(&bytes)!=id{return Err("INVALID_ARGUMENT".into());}
                if is_pq(ext,&bytes)?{return Ok(Value::Null);}
                super::payment::require_active(ext,&bytes)?;
                // Signing, proving and PCZT export start here: never for pre-rebind work (#482).
                super::operations::refuse_rebound(ext,&bytes)?;
                return match load(ext,&bytes)? {None=>Ok(Value::Null),Some(stored)=>{
                    stored.wire.try_into_standard_proposal(&p,db).map_err(|_|Failure::from("STALE_PROPOSAL"))?;
                    stored.bound_review(ext,&p,&parameters,id)
                }};
            }
            let account_text=string(input,"accountId")?;
            let uuid=uuid::Uuid::parse_str(account_text).map_err(|_|Failure::from("INVALID_ARGUMENT"))?;
            if uuid.to_string()!=account_text{return Err("INVALID_ARGUMENT".into());}
            let account=zcash_client_sqlite::AccountUuid::from_uuid(uuid);
            if db.get_account(account)?.is_none(){return Err("ACCOUNT_NOT_FOUND".into());}
            let policy=input.get("policy").ok_or(Failure::from("INVALID_ARGUMENT"))?;
            fields(policy,&["spendPools","transparent","changePool","feeRule","confirmations","expiry","lockExpiryBlocks"])?;
            if string(policy,"feeRule")?!="zip317-standard"{return Err("INVALID_ARGUMENT".into());}
            let pools=policy.get("spendPools").and_then(Value::as_array).ok_or(Failure::from("INVALID_ARGUMENT"))?;
            if pools.is_empty()||pools.len()>3{return Err("INVALID_ARGUMENT".into());}
            let mut shielded=std::collections::BTreeSet::new();let mut transparent=false;
            for v in pools {let s=v.as_str().ok_or(Failure::from("INVALID_ARGUMENT"))?;
                if s=="transparent" {if transparent{return Err("INVALID_ARGUMENT".into());}transparent=true;}
                else if !shielded.insert(pool(s)?) {return Err("INVALID_ARGUMENT".into());}
            }
            let mut spend=SpendPolicy::shielded_pools(shielded);
            match string(policy,"transparent")? {"allow-owned" if transparent=>spend=spend.with_transparent(TransparentSpendPolicy::any_account_addr()),"allow-owned"|"disallow"=>{},_=>return Err("INVALID_ARGUMENT".into())};
            let change_pool=pool(string(policy,"changePool")?)?;
            let c=policy.get("confirmations").ok_or(Failure::from("INVALID_ARGUMENT"))?;
            fields(c,&["trusted","untrusted","allowZeroConfirmationShielding"])?;
            let confirmations=ConfirmationsPolicy::new(height(c,"trusted")?.try_into().map_err(|_|Failure::from("INVALID_ARGUMENT"))?,height(c,"untrusted")?.try_into().map_err(|_|Failure::from("INVALID_ARGUMENT"))?,c.get("allowZeroConfirmationShielding").and_then(Value::as_bool).ok_or(Failure::from("INVALID_ARGUMENT"))?).map_err(|_|Failure::from("INVALID_ARGUMENT"))?;
            let shielding=match input.get("kind") {None=>false,Some(Value::String(s)) if s=="shield"=>true,_=>return Err("INVALID_ARGUMENT".into())};
            if shielding&&(!transparent||string(policy,"transparent")?!="allow-owned"){return Err("UNSUPPORTED_POOL".into());}
            let request=if shielding {if input.get("payments").is_some()||input.get("amounts").is_some(){return Err("INVALID_ARGUMENT".into());}None}else{
                if input.get("threshold").is_some()||input.get("fromAddresses").is_some(){return Err("INVALID_ARGUMENT".into());}Some(payments(input,&p)?)};
            let threshold=if shielding {money(input,"threshold")?}else{Zatoshis::ZERO};
            let mut sources=std::collections::BTreeMap::new();
            if let Some(value)=input.get("fromAddresses") {
                let list=value.as_array().ok_or(Failure::from("INVALID_ARGUMENT"))?;
                if list.len()>256{return Err("RESOURCE_LIMIT".into());}
                for value in list {
                    let address=value.as_str().ok_or(Failure::from("INVALID_ARGUMENT"))?;
                    if address.len()>2048{return Err("RESOURCE_LIMIT".into());}
                    let Some(zcash_keys::address::Address::Transparent(t))=zcash_keys::address::Address::decode(&p,address) else{return Err("INVALID_ARGUMENT".into());};
                    sources.insert(zcash_keys::address::Address::Transparent(t).encode(&p),t);
                }
            }
            let max_fee=input.get("maxFee").map(|_|money(input,"maxFee")).transpose()?;
            // Canonical intent describes requested work, never current inputs, target,
            // revision or the random lock owner. Omitted sources stay an all-owned selector.
            let mut canonical_policy=policy.clone();
            canonical_policy["spendPools"].as_array_mut().unwrap().sort_by(|a,b|a.as_str().cmp(&b.as_str()));
            let genesis:Vec<u8>=ext.query_row("SELECT genesis FROM ext_wallet_storage WHERE id=1",[],|r|r.get(0))?;
            let intent=json!([account_text,if shielding{"shield"}else{"transfer"},request.as_ref().map(|r|r.to_uri()),
                if shielding{Some(u64::from(threshold).to_string())}else{None},
                if input.get("fromAddresses").is_some(){Some(sources.keys().cloned().collect::<Vec<_>>())}else{None},
                canonical_policy,max_fee.map(|v|u64::from(v).to_string())]).to_string();
            let identity=intent_identity(input,&parameters,&genesis,&intent)?;
            // A key that names a post-quantum operation is never an ordinary replay.
            let replay=match replayed(ext,identity.as_ref(),false) {
                // A wallet rebound from a built-in preset (#455): the exact same intent stored
                // under a predecessor document still names its retained operation. A mainnet
                // wallet may hold keys from both predecessors (#482): try each.
                Err(e) if e.0=="IDEMPOTENCY_CONFLICT" => {
                    let mut found=None;
                    for old in super::schema::predecessors(&parameters,&genesis) {
                        if let Ok(Some(id))=replayed(ext,intent_identity(input,old,&genesis,&intent)?.as_ref(),false) {found=Some(id);break;}
                    }
                    Some(found.ok_or(e)?)
                },
                other=>other?,
            };
            if let Some(id)=replay {
                // The intent digest covers the account, so the stored one is the caller's.
                return load_active(ext,&id)?.bound_review(ext,&p,&parameters,&hex::encode(id));
            }
            if operation=="proposal_lookup_intent" {if identity.is_none(){return Err("INVALID_ARGUMENT".into());}return Ok(Value::Null);}
            if super::revision::read(ext)?!=string(input,"revision")? {return Err("STALE_REVISION".into());}
            if !db.get_wallet_summary(confirmations)?.is_some_and(|s|s.is_synced()){return Err("SYNC_REQUIRED".into());}
            let target=u32::from(db.chain_height()?.ok_or(Failure::from("SYNC_REQUIRED"))?).checked_add(1).ok_or(Failure::from("RESOURCE_LIMIT"))?;
            let lock_blocks=height(policy,"lockExpiryBlocks")?;
            if lock_blocks==0{return Err("INVALID_ARGUMENT".into());}
            target.checked_add(lock_blocks).ok_or(Failure::from("INVALID_ARGUMENT"))?;
            let mut id=[0;32];getrandom::fill(&mut id).map_err(|_|Failure::from("ENTROPY_UNAVAILABLE"))?;
            let selector=GreedyInputSelector::new();
            let strategy=SingleOutputChangeStrategy::new(StandardFeeRule::Zip317,None,change_pool,DustOutputPolicy::default());
            let version=zcash_primitives::transaction::TxVersion::suggested_for_branch(BranchId::for_height(&p,target.into()));
            let wire=if shielding {
                let owned=db.get_transparent_receivers(account,true,false)?;
                let addresses=if input.get("fromAddresses").is_none(){owned.keys().copied().collect::<Vec<_>>()}else{
                    if sources.values().any(|a|!owned.contains_key(a)){return Err("INVALID_ARGUMENT".into());}
                    sources.values().copied().collect::<Vec<_>>()};
                if addresses.is_empty(){return Err("NOTHING_TO_SHIELD".into());}
                super::view_only::refuse_spend(db,account,true)?;
                let plan=propose_shielding::<_,_,_,_,rusqlite::Error>(db,&p,&selector,&strategy,threshold,&addresses,account,confirmations,
                    zcash_client_backend::data_api::CoinbaseFilter::AllTransparentOutputs,Some(LockRequest::new(LockOwner::new(id),lock_blocks)))
                    .map_err(|e|Failure::from(match e {zcash_client_backend::data_api::error::Error::InsufficientFunds{..}|zcash_client_backend::data_api::error::Error::Change(zcash_client_backend::fees::ChangeError::InsufficientFunds{..})=>"NOTHING_TO_SHIELD",zcash_client_backend::data_api::error::Error::Proposal(zcash_client_backend::proposal::ProposalError::SaplingOutputWithExternalInput)=>"UNSUPPORTED_POOL",zcash_client_backend::data_api::error::Error::ScanRequired=>"SYNC_REQUIRED",_=>"BACKEND_ERROR"}))?;
                wire::Proposal::from_standard_proposal(&plan.with_proposed_version(Some(version)))
            }else{
                super::view_only::refuse_spend(db,account,false)?;
                let plan=propose_transfer::<_,_,_,_,rusqlite::Error>(db,&p,account,&selector,&strategy,request.unwrap(),confirmations,&spend,Some(LockRequest::new(LockOwner::new(id),lock_blocks)),Some(version))
                    .map_err(|e|Failure::from(match e {zcash_client_backend::data_api::error::Error::InsufficientFunds{..}=>"INSUFFICIENT_FUNDS",
                        // A PQ-only (Bonsai) recipient: the app must use the Bonsai send API (#453).
                        zcash_client_backend::data_api::error::Error::NoteSelection(zcash_client_backend::data_api::wallet::input_selection::GreedyInputSelectorError::PqTransparentPaymentRequired)=>"BONSAI_SEND_REQUIRED",zcash_client_backend::data_api::error::Error::Proposal(zcash_client_backend::proposal::ProposalError::SaplingOutputWithExternalInput)=>"UNSUPPORTED_POOL",zcash_client_backend::data_api::error::Error::ScanRequired=>"SYNC_REQUIRED",_=>"BACKEND_ERROR"}))?;
                wire::Proposal::from_standard_proposal(&plan)
            };
            if wire.steps.len()>16{return Err("RESOURCE_LIMIT".into());}
            // ZIP 219: from NU8 no step may net-deposit into Sapling. Refuse with a stable code
            // here rather than surfacing the builder's SaplingDeposit at construction time.
            if p.is_nu_active(NetworkUpgrade::Nu8,target.into()){refuse_sapling_deposit(&project(&wire,account_text,0)?)?;}
            let mut total=0u64;
            for step in &wire.steps {
                let balance=step.balance.as_ref().ok_or(Failure::from("BACKEND_ERROR"))?;
                for change in &balance.proposed_change {if !change.is_ephemeral&&pool_name(change.value_pool)?!=string(policy,"changePool")?{return Err("UNSUPPORTED_POOL".into());}}
                total=total.checked_add(balance.fee_required).ok_or(Failure::from("RESOURCE_LIMIT"))?;
            }
            if max_fee.is_some_and(|max|total>u64::from(max)){return Err("FEE_LIMIT_EXCEEDED".into());}
            let encoded=wire.encode_to_vec();
            if encoded.len()>2097152{return Err("RESOURCE_LIMIT".into());}
            super::revision::advance(ext)?;
            let revision=super::revision::read(ext)?;
            let genesis:Vec<u8>=ext.query_row("SELECT genesis FROM ext_wallet_storage WHERE id=1",[],|r|r.get(0))?;
            let review=bind_review(review(&wire,&p,account_text,&hex::encode(id),policy,&revision)?,&encoded,&parameters,&genesis,policy);
            let sequence=next_sequence(ext)?;
            ext.execute("INSERT INTO ext_wallet_proposals(sequence,operation,account,plan,policy,revision,kind) VALUES(?1,?2,?3,?4,?5,?6,0)",rusqlite::params![sequence,&id[..],uuid,encoded,policy.to_string(),revision])?;
            record_intent(ext,identity,&id)?;
            Ok(review)
        })
    })
}
/// The idempotency identity of a request: its key digest and its canonical intent digest
/// (bound to the network and wallet). Shared by ordinary and PQ proposals (#459).
pub(super) fn intent_identity(
    input: &Value,
    parameters: &[u8],
    genesis: &[u8],
    intent: &str,
) -> Result<Option<(String, String)>> {
    let Some(value) = input.get("idempotencyKey") else {
        return Ok(None);
    };
    let key = value.as_str().ok_or(Failure::from("INVALID_ARGUMENT"))?;
    if key.is_empty() || key.len() > 1024 {
        return Err("INVALID_ARGUMENT".into());
    }
    Ok(Some((
        digest(b"zakura-wallet-idempotency-key/1", &[key.as_bytes()]),
        digest(
            b"zakura-wallet-intent/1",
            &[parameters, genesis, intent.as_bytes()],
        ),
    )))
}

/// The operation a key already names, if any: another intent, or an operation of the other
/// kind, is a conflict. The caller admits the replay (an abandoned operation is terminal).
pub(super) fn replayed(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    identity: Option<&(String, String)>,
    pq: bool,
) -> Result<Option<Vec<u8>>> {
    let Some((key, intent)) = identity else {
        return Ok(None);
    };
    let found = ext
        .query_row(
            "SELECT intent,operation FROM ext_wallet_proposal_intents WHERE key=?1",
            [key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
        )
        .optional()?;
    let Some((stored, id)) = found else {
        return Ok(None);
    };
    if stored != *intent || is_pq(ext, &id)? != pq {
        return Err("IDEMPOTENCY_CONFLICT".into());
    }
    Ok(Some(id))
}

/// The next value of the journal's shared operation sequence.
pub(super) fn next_sequence(ext: &zcash_client_sqlite::ExtensionTransaction<'_>) -> Result<i64> {
    ext.query_row(
        "SELECT COALESCE(MAX(sequence),0) FROM ext_wallet_proposals",
        [],
        |r| r.get::<_, i64>(0),
    )?
    .checked_add(1)
    .ok_or(Failure::from("RESOURCE_LIMIT"))
}

pub(super) fn record_intent(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    identity: Option<(String, String)>,
    id: &[u8],
) -> Result<()> {
    if let Some((key, intent)) = identity {
        ext.execute(
            "INSERT INTO ext_wallet_proposal_intents VALUES(?1,?2,?3)",
            rusqlite::params![key, intent, id],
        )?;
    }
    Ok(())
}

pub fn proposal_call(
    generation: u32,
    operation: &str,
    input: &str,
) -> std::result::Result<String, String> {
    if input.len() > 65536 {
        return Err("RESOURCE_LIMIT".into());
    }
    let value = serde_json::from_str(input).map_err(|_| "INVALID_ARGUMENT")?;
    execute(generation, operation, &value)
        .map(|v| v.to_string())
        .map_err(|e| e.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn step(inputs: &[(&str, u64)], outputs: &[(&str, u64)]) -> Value {
        json!({
            "inputs": inputs.iter().map(|(p, v)| json!({"pool": p, "value": v.to_string()})).collect::<Vec<_>>(),
            "outputs": outputs.iter().map(|(p, v)| json!({"pool": p, "amount": v.to_string()})).collect::<Vec<_>>(),
        })
    }
    #[test]
    fn zip219_refuses_net_sapling_deposits() {
        // Sapling change funded by Ironwood.
        assert_eq!(
            refuse_sapling_deposit(&[step(
                &[("ironwood", 100_000)],
                &[("ironwood", 40_000), ("sapling", 50_000)]
            )])
            .unwrap_err()
            .0,
            "UNSUPPORTED_POOL"
        );
        // Shielding transparent funds to Sapling.
        assert!(
            refuse_sapling_deposit(&[step(&[("transparent", 200_000)], &[("sapling", 190_000)])])
                .is_err()
        );
        // Payment to a Sapling receiver funded partly by Ironwood.
        assert!(
            refuse_sapling_deposit(&[step(
                &[("sapling", 10_000), ("ironwood", 90_000)],
                &[("sapling", 80_000)]
            )])
            .is_err()
        );
        // Any later step depositing is enough.
        assert!(
            refuse_sapling_deposit(&[
                step(&[("sapling", 10)], &[("sapling", 5)]),
                step(&[("transparent", 10)], &[("sapling", 1)])
            ])
            .is_err()
        );
    }
    #[test]
    fn zip219_allows_sapling_transfers_and_withdrawals() {
        // Sapling -> Sapling with Sapling change; fee comes out of Sapling.
        refuse_sapling_deposit(&[step(
            &[("sapling", 100_000)],
            &[("sapling", 60_000), ("sapling", 30_000)],
        )])
        .unwrap();
        // Withdrawal to Ironwood and transparent.
        refuse_sapling_deposit(&[step(
            &[("sapling", 100_000)],
            &[("ironwood", 50_000), ("transparent", 40_000)],
        )])
        .unwrap();
        // Ironwood-only default policy is unaffected.
        refuse_sapling_deposit(&[step(&[("ironwood", 100_000)], &[("ironwood", 90_000)])]).unwrap();
        // Exactly balanced Sapling.
        refuse_sapling_deposit(&[step(&[("sapling", 5), ("ironwood", 5)], &[("sapling", 5)])])
            .unwrap();
    }
}
