//! Bonsai (ZIP 333 PQ transparent) receive side: receipts, balance and history (#453).
//!
//! Every protocol step is upstream's `WalletDb::sync_pq_transparent_account`: which
//! receivers are read, from which height, the index and chain checks, the parsing of indexed
//! transactions and the storage of receipts. The light-server transport lives in the host, so
//! this serves upstream's [`PqIndex`] from answers the host already fetched. A request with
//! no answer yet is recorded and the call returns `{"status":"needs","requests":[...]}`; the
//! host fetches exactly those and calls again. Upstream commits each round and resumes from
//! its checkpoints, so repeating a call is idempotent and converges.
use std::{
    cell::RefCell,
    collections::HashMap,
    future::Future,
    pin::pin,
    rc::Rc,
    task::{Context, Poll, Waker},
};

use rusqlite::Connection;
use serde_json::{Value, json};
use tonic::{Code, Status};
use zcash_client_backend::{
    data_api::wallet::ConfirmationsPolicy,
    pq_transparent::history::{PqIndex, PqIndexStream},
    proto::{
        compact_formats::CompactBlock,
        service::{
            BlockId, GetAddressUtxosArg, GetAddressUtxosReply, LightdInfo, RawTransaction,
            TransparentAddressBlockFilter, TxFilter,
        },
    },
};
use zcash_client_sqlite::{
    AccountUuid,
    wallet::pq_transparent::{PqTransparentBalance, PqTransparentBalanceStatus, PqTransparentSync},
};
use zcash_protocol::TxId;

use super::accounts::{Failure, Result, bonsai_account, fields, height};

/// One request upstream discovery or the broadcast check made, as the host fetches it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Request {
    Info,
    /// A block by height. A read made after a receiver-history read names that read
    /// (`after`), so the engine's check that the chain did not change during the history
    /// read gets an answer the host fetched after the history, never the answer of the
    /// check made before it (#459).
    Block(u64, Option<String>),
    Range(u64, u64),
    Taddr(String, u64, u64),
    /// The `n`th latest-tip read of one call (from 1; the first keeps the id `latest`). Each read is its own request, so a
    /// check that compares two tips (broadcast admission reads one before and one after
    /// validating) gets two observations the host fetched at different times, never the
    /// same answer twice (#459).
    Latest(u32),
    Utxos(Vec<String>),
    /// A transaction by txid, hex in protocol byte order.
    Tx(String),
}

impl Request {
    fn id(&self) -> String {
        match self {
            Request::Info => "info".into(),
            Request::Block(h, None) => format!("block:{h}"),
            Request::Block(h, Some(after)) => format!("block:{h}:after:{after}"),
            Request::Range(s, e) => format!("range:{s}:{e}"),
            Request::Taddr(a, s, e) => format!("taddr:{a}:{s}:{e}"),
            Request::Latest(1) => "latest".into(),
            Request::Latest(n) => format!("latest:{n}"),
            Request::Utxos(a) => format!("utxos:{}", a.join(",")),
            Request::Tx(t) => format!("tx:{t}"),
        }
    }

    pub(super) fn json(&self) -> Value {
        let id = self.id();
        match self {
            Request::Info => json!({ "id": id, "method": "getLightdInfo" }),
            Request::Block(h, _) => json!({ "id": id, "method": "getBlock", "height": h }),
            Request::Range(s, e) => {
                json!({ "id": id, "method": "getBlockRange", "start": s, "end": e })
            }
            Request::Taddr(a, s, e) => json!({
                "id": id, "method": "getTaddressTransactions", "address": a, "start": s, "end": e
            }),
            Request::Latest(_) => json!({ "id": id, "method": "getLatestBlock" }),
            Request::Utxos(a) => json!({ "id": id, "method": "getAddressUtxos", "addresses": a }),
            Request::Tx(t) => json!({ "id": id, "method": "getTransaction", "txid": t }),
        }
    }
}

/// Serves upstream's index requests from host answers, recording the ones it lacks.
#[derive(Clone)]
pub(super) struct Replay {
    replies: Rc<HashMap<String, Value>>,
    pub(super) misses: Rc<RefCell<Vec<Request>>>,
    latest: u32,
    /// The id of this call's last receiver-history read, if any.
    history: Option<String>,
}

impl Replay {
    pub(super) fn new(replies: HashMap<String, Value>) -> Self {
        Self {
            replies: Rc::new(replies),
            misses: Rc::default(),
            latest: 0,
            history: None,
        }
    }
}

/// The status a missing answer fails with; [`Replay::misses`] says what to fetch.
fn missing() -> Status {
    Status::unavailable("answer not fetched yet")
}

const HOST_ANSWER: &str = "invalid host answer";

fn bad(_: impl std::fmt::Debug) -> Status {
    Status::data_loss(HOST_ANSWER)
}

fn bytes(v: &Value, key: &str) -> std::result::Result<Vec<u8>, Status> {
    hex::decode(v.get(key).and_then(Value::as_str).ok_or_else(|| bad(key))?).map_err(bad)
}

fn number(v: &Value, key: &str) -> std::result::Result<u64, Status> {
    v.get(key).and_then(Value::as_u64).ok_or_else(|| bad(key))
}

fn raw_transaction(v: &Value) -> std::result::Result<RawTransaction, Status> {
    Ok(RawTransaction {
        data: bytes(v, "data")?,
        height: number(v, "height")?,
    })
}

fn block(v: &Value) -> std::result::Result<CompactBlock, Status> {
    Ok(CompactBlock {
        height: number(v, "height")?,
        hash: bytes(v, "hash")?,
        prev_hash: bytes(v, "prevHash")?,
        ..Default::default()
    })
}

impl Replay {
    fn answer(&self, request: Request) -> std::result::Result<&Value, Status> {
        match self.replies.get(&request.id()) {
            Some(v) => Ok(v),
            None => {
                let mut misses = self.misses.borrow_mut();
                if !misses.contains(&request) {
                    misses.push(request);
                }
                Err(missing())
            }
        }
    }

    fn list(&self, request: Request) -> std::result::Result<&Vec<Value>, Status> {
        self.answer(request)?.as_array().ok_or_else(|| bad("list"))
    }
}

impl PqIndex for Replay {
    async fn lightd_info(&mut self) -> std::result::Result<LightdInfo, Status> {
        let v = self.answer(Request::Info)?;
        Ok(LightdInfo {
            pq_transparent_support: v
                .get("pqTransparentSupport")
                .and_then(Value::as_bool)
                .ok_or_else(|| bad("pqTransparentSupport"))?,
            chain_name: v
                .get("chainName")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("chainName"))?
                .into(),
            ..Default::default()
        })
    }

    async fn block(&mut self, height: u64) -> std::result::Result<CompactBlock, Status> {
        block(self.answer(Request::Block(height, self.history.clone()))?)
    }

    async fn block_range(
        &mut self,
        start: u64,
        end: u64,
    ) -> std::result::Result<impl PqIndexStream<CompactBlock>, Status> {
        Ok(Answers(
            self.list(Request::Range(start, end))?
                .iter()
                .map(block)
                .collect(),
        ))
    }

    async fn taddress_transactions(
        &mut self,
        filter: TransparentAddressBlockFilter,
    ) -> std::result::Result<impl PqIndexStream<RawTransaction>, Status> {
        let range = filter.range.ok_or_else(|| bad("range"))?;
        let start = range.start.ok_or_else(|| bad("start"))?.height;
        let end = range.end.ok_or_else(|| bad("end"))?.height;
        let request = Request::Taddr(filter.address, start, end);
        let id = request.id();
        let answers = self.list(request)?;
        let answers = Answers(
            answers
                .iter()
                .map(raw_transaction)
                .collect(),
        );
        self.history = Some(id);
        Ok(answers)
    }

    async fn latest_block(&mut self) -> std::result::Result<BlockId, Status> {
        // A bounded transcript: no upstream check reads the tip more than a few times.
        if self.latest >= 16 {
            return Err(bad("latest"));
        }
        self.latest += 1;
        let v = self.answer(Request::Latest(self.latest))?;
        Ok(BlockId {
            height: number(v, "height")?,
            hash: bytes(v, "hash")?,
        })
    }

    async fn address_utxos(
        &mut self,
        arg: GetAddressUtxosArg,
    ) -> std::result::Result<impl PqIndexStream<GetAddressUtxosReply>, Status> {
        // Upstream asks for every UTXO of the addresses; the host answers exactly that.
        if arg.start_height != 0 || arg.max_entries != 0 {
            return Err(bad("utxo arguments"));
        }
        Ok(Answers(
            self.list(Request::Utxos(arg.addresses))?
                .iter()
                .map(|v| {
                    Ok(GetAddressUtxosReply {
                        address: v
                            .get("address")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .into(),
                        txid: bytes(v, "txid")?,
                        index: i32::try_from(number(v, "index")?).map_err(bad)?,
                        script: bytes(v, "script")?,
                        value_zat: i64::try_from(number(v, "valueZat")?).map_err(bad)?,
                        height: number(v, "height")?,
                        // Upstream refuses a PQ output as legacy funding; keep the marker.
                        pq: v
                            .get("pq")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                            .then(Default::default),
                    })
                })
                .collect(),
        ))
    }

    async fn transaction(
        &mut self,
        filter: TxFilter,
    ) -> std::result::Result<RawTransaction, Status> {
        raw_transaction(self.answer(Request::Tx(hex::encode(&filter.hash)))?)
    }
}

/// A streamed answer the host already fetched; a malformed message fails where it stands,
/// as a broken message ends a gRPC stream.
struct Answers<T>(std::collections::VecDeque<std::result::Result<T, Status>>);

impl<T> PqIndexStream<T> for Answers<T> {
    async fn message(&mut self) -> std::result::Result<Option<T>, Status> {
        self.0.pop_front().transpose()
    }
}

/// Runs a future that never waits: every [`Replay`] answer is ready at once.
pub(super) fn run<T>(future: impl Future<Output = T>) -> Result<T> {
    let mut future = pin!(future);
    match future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(v) => Ok(v),
        Poll::Pending => Err("INTERNAL".into()),
    }
}

/// Maps an upstream discovery status to a runtime tag (#455 I10). An unsupported server
/// capability, a wallet policy, a transient index state, a bad server answer and damaged
/// local storage stay distinct: only a bad answer is `PROTOCOL_MISMATCH`, and local data
/// upstream cannot read is `STORAGE_ERROR`, never a protocol fault.
pub(super) fn status_failure(status: &Status) -> Failure {
    match status.code() {
        // `check_index`: the server does not index PQ receivers for this network.
        Code::FailedPrecondition if status.message().contains("PQ receiver indexing") => {
            "METHOD_NOT_SUPPORTED".into()
        }
        Code::Unimplemented => "METHOD_NOT_SUPPORTED".into(),
        Code::FailedPrecondition => "ROLE_PRECONDITION".into(),
        // The index is behind the wallet or the chain changed during the read: sync again.
        Code::Unavailable | Code::Aborted | Code::OutOfRange | Code::NotFound => {
            "SYNC_REQUIRED".into()
        }
        // `bad`: a host answer that does not decode is the server's fault.
        Code::DataLoss if status.message() == HOST_ANSWER => "PROTOCOL_MISMATCH".into(),
        // Upstream's own stored rows (a key index, a checkpoint) or its database.
        Code::DataLoss | Code::Internal => "STORAGE_ERROR".into(),
        _ => "PROTOCOL_MISMATCH".into(),
    }
}

/// Bonsai discovery and its stored reads take the same account precondition as Bonsai
/// address issuance: the account exists and derives from a seed. A view-only or
/// imported-key account has no PQ keys, so it is unsupported, not damaged (#455 I10).
pub(super) fn bonsai_capable<C, P, CL, R>(
    db: &zcash_client_sqlite::WalletDb<C, P, CL, R>,
    account: AccountUuid,
) -> Result<()>
where
    C: std::borrow::Borrow<Connection>,
    P: zcash_protocol::consensus::Parameters,
{
    use zcash_client_backend::data_api::{Account, WalletRead};
    let record = db
        .get_account(account)?
        .ok_or(Failure::from("ACCOUNT_NOT_FOUND"))?;
    if record.source().key_derivation().is_none() {
        return Err("SIGNER_CAPABILITY_MISMATCH".into());
    }
    Ok(())
}

fn balance_json(b: &PqTransparentBalance) -> Value {
    json!({
        "tipHeight": b.tip.height,
        "tipHash": hex::encode(&b.tip.hash),
        "spendable": b.spendable_value.into_u64().to_string(),
        "locked": b.locked_value.into_u64().to_string(),
        "pending": b.value_pending_spendability.into_u64().to_string(),
        "total": b.total().into_u64().to_string(),
    })
}

/// The account's Bonsai receipts, oldest first, from upstream's stored discovery results.
fn history<C, P, CL, R>(
    db: &mut zcash_client_sqlite::WalletDb<C, P, CL, R>,
    account: AccountUuid,
) -> Result<Value>
where
    C: std::borrow::BorrowMut<Connection>,
{
    let rows: String = db.transactionally_with_extension(|_, ext| {
        ext.query_row(
            "SELECT json_group_array(json_array(txid, output_index, key_index, value_zat,
                 mined_height, spent_by)) FROM (
             SELECT hex(r.txid) AS txid, r.output_index, r.key_index, r.value_zat,
                 t.mined_height, hex(r.spent_by) AS spent_by
             FROM pq_transparent_receipts r
             JOIN pq_transparent_transactions t ON t.txid = r.txid
             JOIN accounts a ON a.id = r.account_id
             WHERE a.uuid = ?1
             ORDER BY t.mined_height, r.txid, r.output_index)",
            [account.expose_uuid()],
            |r| r.get(0),
        )
    })?;
    let rows: Vec<Value> = serde_json::from_str(&rows).map_err(|_| Failure::from("INTERNAL"))?;
    // Stored txids are in internal byte order; show them as block explorers do.
    let txid = |v: &Value| -> Option<String> {
        let bytes: [u8; 32] = hex::decode(v.as_str()?).ok()?.try_into().ok()?;
        Some(TxId::from_bytes(bytes).to_string())
    };
    rows.iter()
        .map(|row| {
            let txid_of = |i| txid(&row[i]);
            Ok(json!({
                "txid": txid_of(0).ok_or(Failure::from("INTERNAL"))?,
                "outputIndex": row[1],
                "keyIndex": row[2],
                "value": row[3].as_u64().ok_or(Failure::from("INTERNAL"))?.to_string(),
                "minedHeight": row[4],
                "spentBy": txid_of(5),
            }))
        })
        .collect::<Result<Vec<_>>>()
        .map(Value::Array)
}

/// The wallet's configured confirmations policy (`createWalletClient({ confirmations })`),
/// which governs Bonsai spendability as it does `getBalance` and `propose` (#453). The
/// host always sends it; an absent field keeps upstream's default for direct callers.
pub(crate) fn confirmations(v: &Value) -> Result<ConfirmationsPolicy> {
    let Some(c) = v.get("confirmations") else {
        return Ok(ConfirmationsPolicy::default());
    };
    fields(
        c,
        &["trusted", "untrusted", "allowZeroConfirmationShielding"],
    )?;
    let count =
        |name| std::num::NonZeroU32::new(height(c, name)?).ok_or(Failure::from("INVALID_ARGUMENT"));
    let zero = c
        .get("allowZeroConfirmationShielding")
        .and_then(Value::as_bool)
        .ok_or(Failure::from("INVALID_ARGUMENT"))?;
    ConfirmationsPolicy::new(count("trusted")?, count("untrusted")?, zero)
        .map_err(|_| Failure::from("INVALID_ARGUMENT"))
}

pub(super) fn replies(v: &Value) -> Result<HashMap<String, Value>> {
    match v.get("replies") {
        None => Ok(HashMap::new()),
        Some(Value::Object(m)) => Ok(m.clone().into_iter().collect()),
        Some(_) => Err("INVALID_ARGUMENT".into()),
    }
}

type Parsed = (AccountUuid, HashMap<String, Value>, ConfirmationsPolicy);

fn parse(input: &str) -> Result<Parsed> {
    if input.len() > 64 << 20 {
        return Err("INVALID_ARGUMENT".into());
    }
    let v: Value = serde_json::from_str(input).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    fields(&v, &["accountId", "replies", "confirmations"])?;
    let account = bonsai_account(&v)?;
    Ok((account, replies(&v)?, confirmations(&v)?))
}

/// One discovery pass over `db` with the host's `replies`.
pub(super) fn sync<C, P, CL, R>(
    db: &mut zcash_client_sqlite::WalletDb<C, P, CL, R>,
    account: AccountUuid,
    replies: HashMap<String, Value>,
    confirmations: ConfirmationsPolicy,
) -> Result<Value>
where
    C: std::borrow::BorrowMut<Connection>,
    P: zcash_protocol::consensus::Parameters,
{
    bonsai_capable(db, account)?;
    let mut index = Replay::new(replies);
    let result = run(db.sync_pq_transparent_account_with(&mut index, account, confirmations))?;
    let misses = index.misses.borrow();
    match result {
        Ok(PqTransparentSync::Complete(balance)) => Ok(json!({
            "status": "complete",
            "balance": balance_json(&balance),
            "history": history(db, account)?,
        })),
        // The signer must provision more keys first (`pq_address_call` does).
        Ok(PqTransparentSync::Provision(range)) => Ok(json!({
            "status": "provision",
            "start": u32::from(range.start),
            "end": u32::from(range.end),
        })),
        Err(_) if !misses.is_empty() => Ok(json!({
            "status": "needs",
            "requests": misses.iter().map(Request::json).collect::<Vec<_>>(),
        })),
        Err(status) => Err(status_failure(&status)),
    }
}

/// Stored Bonsai balance and history, with no server request, only while discovery covers
/// the wallet's tip. A rewind (or a birthday moved earlier) withdraws that coverage, and the
/// stored receipts may then name blocks that are no longer on the chain: a receipt mined in
/// a replaced block, or spent by a transaction that was. Until a sync covers the tip again,
/// the read reports neither, as `getHistory({ bonsai: true })` does (#455 I11).
pub(super) fn read<C, P, CL, R>(
    db: &mut zcash_client_sqlite::WalletDb<C, P, CL, R>,
    account: AccountUuid,
    confirmations: ConfirmationsPolicy,
) -> Result<Value>
where
    C: std::borrow::BorrowMut<Connection>,
    P: zcash_protocol::consensus::Parameters,
{
    bonsai_capable(db, account)?;
    Ok(match db.pq_transparent_balance(account, confirmations)? {
        PqTransparentBalanceStatus::Complete(b) => {
            json!({ "balance": balance_json(&b), "history": history(db, account)? })
        }
        _ => json!({ "balance": Value::Null, "history": [] }),
    })
}

/// `pq_history_call(generation, op, input)`: `op` is `sync` (one discovery pass with the
/// host's fetched `replies`) or `read` (stored balance and history only).
pub fn pq_history_call(
    generation: u32,
    op: &str,
    input: &str,
) -> std::result::Result<String, String> {
    let run = || -> Result<Value> {
        let (account, replies, policy) = parse(input)?;
        super::with_bonsai_wallet(generation, |db| match op {
            "sync" => sync(db, account, replies, policy),
            "read" => read(db, account, policy),
            _ => Err("INVALID_ARGUMENT".into()),
        })
    };
    run().map(|v| v.to_string()).map_err(|e| e.0)
}

#[cfg(test)]
mod tests {
    /// #453: the configured confirmations are parsed strictly; absence alone means
    /// upstream's default, for direct callers.
    #[test]
    fn malformed_confirmations_are_invalid_argument() {
        use serde_json::json;
        let ok = |t: serde_json::Value, u: serde_json::Value, z: serde_json::Value| json!({"confirmations": {"trusted": t, "untrusted": u, "allowZeroConfirmationShielding": z}});
        assert!(super::confirmations(&json!({})).is_ok());
        assert!(super::confirmations(&ok(json!(1), json!(1), json!(true))).is_ok());
        assert!(super::confirmations(&ok(json!(u32::MAX), json!(u32::MAX), json!(false))).is_ok());
        for bad in [
            json!({"confirmations": null}),
            json!({"confirmations": "3"}),
            json!({"confirmations": [3, 3, false]}),
            json!({"confirmations": {}}),
            json!({"confirmations": {"trusted": 3, "allowZeroConfirmationShielding": false}}),
            ok(json!(0), json!(3), json!(false)),
            ok(json!(3), json!(0), json!(false)),
            ok(json!(-1), json!(3), json!(false)),
            ok(json!(1.5), json!(3), json!(false)),
            ok(json!("3"), json!(3), json!(false)),
            ok(json!(null), json!(3), json!(false)),
            ok(json!(u64::from(u32::MAX) + 1), json!(3), json!(false)),
            ok(json!(3), json!(3), json!(0)),
            ok(json!(3), json!(3), json!("false")),
            ok(json!(3), json!(3), json!(null)),
        ] {
            assert_eq!(
                super::confirmations(&bad).unwrap_err().0,
                "INVALID_ARGUMENT",
                "{bad}"
            );
        }
    }

    use super::*;
    use zcash_client_backend::pq_transparent::history::check_index_with;
    use zcash_protocol::consensus::NetworkType;

    fn replay(replies: Value) -> Replay {
        let replies = replies.as_object().unwrap().clone().into_iter().collect();
        Replay {
            replies: Rc::new(replies),
            misses: Rc::default(),
            latest: 0,
            history: None,
        }
    }

    #[test]
    fn bonsai_admission_precedes_wallet_lookup() {
        use super::super::{DOMAIN, pq_send_call, pq_send_sign};

        // Direct Bonsai callers may use compact UUIDs. History checks its
        // fields before lookup, while send interprets the operation afterwards.
        let input = r#"{"accountId":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}"#;
        let read = |input| pq_history_call(0, "read", input).unwrap_err();
        assert_eq!(read(input), "STALE_HANDLE");
        assert_eq!(
            pq_send_call(0, "propose", "{}").unwrap_err(),
            "STALE_HANDLE"
        );
        DOMAIN.with(|domain| {
            let _guard = domain.borrow_mut();
            assert_eq!(read(input), "STORAGE_BUSY");
            assert_eq!(read(r#"{"accountId":"bad"}"#), "INVALID_ARGUMENT");
            assert_eq!(
                pq_send_call(0, "sign", "{}").unwrap_err(),
                "INVALID_ARGUMENT"
            );
            assert_eq!(pq_send_call(0, "cancel", "{}").unwrap_err(), "STORAGE_BUSY");
            assert_eq!(
                pq_send_sign(0, "bad", vec![], vec![]).unwrap_err(),
                "INVALID_MNEMONIC"
            );
            assert_eq!(
                pq_send_sign(0, "bad", vec![], vec![0xff]).unwrap_err(),
                "INVALID_ARGUMENT"
            );
        });
    }

    #[test]
    fn a_missing_answer_is_listed_once_for_the_host_to_fetch() {
        let mut index = replay(json!({}));
        assert!(
            run(check_index_with(&mut index, NetworkType::Regtest))
                .unwrap()
                .is_err()
        );
        assert!(
            run(check_index_with(&mut index, NetworkType::Regtest))
                .unwrap()
                .is_err()
        );
        assert_eq!(*index.misses.borrow(), vec![Request::Info]);
        assert_eq!(Request::Info.json()["method"], "getLightdInfo");
    }

    #[test]
    fn a_server_without_pq_support_fails_explicitly() {
        let mut index =
            replay(json!({"info": {"pqTransparentSupport": false, "chainName": "regtest"}}));
        let status = run(check_index_with(&mut index, NetworkType::Regtest))
            .unwrap()
            .unwrap_err();
        assert!(index.misses.borrow().is_empty());
        assert_eq!(status_failure(&status).0, "METHOD_NOT_SUPPORTED");
        let mut ok =
            replay(json!({"info": {"pqTransparentSupport": true, "chainName": "regtest"}}));
        assert!(
            run(check_index_with(&mut ok, NetworkType::Regtest))
                .unwrap()
                .is_ok()
        );
    }

    /// #455 B6: a restored phrase follows the documented sequence without a failing step:
    /// discovery asks for keys, provisioning alone stores them (issuing nothing), discovery
    /// completes, and only then is a Bonsai address issued.
    #[test]
    fn a_restored_account_provisions_then_discovers_then_issues() {
        use secrecy::SecretVec;
        use zcash_client_backend::data_api::{AccountBirthday, WalletWrite, chain::ChainState};
        use zcash_client_sqlite::{WalletDb, wallet::init::WalletMigrator};
        use zcash_primitives::block::BlockHash;

        const PHRASE: &str = "legal winner thank year wave sausage worth useful legal winner thank yellow";
        let params = crate::Document::parse(
            br#"{"encoding":"regtest","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#,
        )
        .unwrap();
        let path = std::env::temp_dir().join(format!("pq-restore-{}.sqlite", uuid::Uuid::new_v4()));
        let mut db = WalletDb::for_path(
            &path,
            params,
            super::super::HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        )
        .unwrap();
        WalletMigrator::new().init_or_migrate(&mut db).unwrap();
        db.set_transparent_ledger_mode(
            zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
        );
        let seed = super::super::pq_address::seed_from_mnemonic(
            SecretVec::new(PHRASE.into()),
            SecretVec::new(vec![]),
        )
        .unwrap();
        let birthday =
            AccountBirthday::from_parts(ChainState::empty(1.into(), BlockHash([0; 32])), None);
        let (record, _) = db
            .import_account_hd("restored", &seed, zip32::AccountId::ZERO, &birthday, None)
            .unwrap();
        let account = zcash_client_backend::data_api::Account::id(&record);
        db.update_chain_tip(10.into()).unwrap();

        // An empty 10-block chain: no receipts to find.
        let block = |h: u64| {
            json!({"height": h, "hash": hex::encode([h as u8; 32]),
            "prevHash": hex::encode([h.saturating_sub(1) as u8; 32])})
        };
        let sync_all = |db: &mut WalletDb<Connection, _, _, _>| {
            let mut replies: HashMap<String, Value> = HashMap::new();
            for _ in 0..64 {
                let out =
                    sync(db, account, replies.clone(), ConfirmationsPolicy::default()).unwrap();
                if out["status"] != "needs" {
                    return out;
                }
                for r in out["requests"].as_array().unwrap() {
                    let answer = match r["method"].as_str().unwrap() {
                        "getLightdInfo" => {
                            json!({"pqTransparentSupport": true, "chainName": "regtest"})
                        }
                        "getBlock" => block(r["height"].as_u64().unwrap()),
                        "getBlockRange" => (r["start"].as_u64().unwrap()
                            ..=r["end"].as_u64().unwrap())
                            .map(block)
                            .collect(),
                        "getTaddressTransactions" => json!([]),
                        m => panic!("unexpected request {m}"),
                    };
                    replies.insert(r["id"].as_str().unwrap().to_owned(), answer);
                }
            }
            panic!("discovery did not converge");
        };
        let provision = |db: &mut WalletDb<Connection, _, _, _>| {
            super::super::pq_address::provision(db, account, &seed).unwrap()
        };
        assert_eq!(sync_all(&mut db)["status"], "provision");
        assert!(provision(&mut db), "the requested keys are stored");
        assert!(!provision(&mut db), "nothing left to provision");
        let done = sync_all(&mut db);
        assert_eq!(done["status"], "complete", "{done}");
        let issued = super::super::pq_address::issue(&mut db, account, &seed, false).unwrap();
        assert_eq!(issued["fresh"], true, "{issued}");
        drop(db);
        std::fs::remove_file(&path).ok();
    }

    /// #455 I10: an unsupported server, a transient index state, a bad server answer and
    /// damaged local data are reported apart.
    #[test]
    fn discovery_failures_keep_their_cause() {
        let tag = |s: Status| status_failure(&s).0;
        assert_eq!(
            tag(Status::failed_precondition(
                "PQ receiver indexing unavailable for the configured network"
            )),
            "METHOD_NOT_SUPPORTED"
        );
        assert_eq!(tag(Status::unimplemented("x")), "METHOD_NOT_SUPPORTED");
        assert_eq!(tag(Status::unavailable("x")), "SYNC_REQUIRED");
        assert_eq!(tag(bad("x")), "PROTOCOL_MISMATCH");
        assert_eq!(tag(Status::invalid_argument("x")), "PROTOCOL_MISMATCH");
        assert_eq!(
            tag(Status::data_loss("invalid stored key index")),
            "STORAGE_ERROR"
        );
        assert_eq!(tag(Status::internal("disk I/O error")), "STORAGE_ERROR");
    }

    #[test]
    fn block_answers_are_decoded_and_malformed_ones_refused() {
        let mut index = replay(json!({
            "block:7": {"height": 7, "hash": "aa", "prevHash": "bb"},
            "block:8": {"height": 8, "hash": "zz", "prevHash": "bb"},
        }));
        let b = run(index.block(7)).unwrap().unwrap();
        assert_eq!((b.height, b.hash, b.prev_hash), (7, vec![0xaa], vec![0xbb]));
        assert_eq!(
            run(index.block(8)).unwrap().unwrap_err().code(),
            Code::DataLoss
        );
    }

    /// #453: a synthetic v7 transaction (upstream builder) paying the account's Bonsai
    /// receiver is discovered through host answers: balance and history appear, and a
    /// second sync over the same chain finds nothing new.
    #[test]
    fn a_synthetic_bonsai_receipt_is_discovered_and_resync_is_idempotent() {
        use rusqlite::Connection;
        use secrecy::SecretVec;
        use zcash_address::unified::{self, Container, Encoding};
        use zcash_client_backend::data_api::{AccountBirthday, WalletWrite, chain::ChainState};
        use zcash_client_sqlite::{WalletDb, wallet::init::WalletMigrator};
        use zcash_primitives::{
            block::BlockHash,
            transaction::{
                TransactionData,
                v7::{PqParts, PqTxOut, V7Fields},
            },
        };
        use zcash_protocol::{consensus::BranchId, value::Zatoshis};
        use zcash_transparent::{
            address::Script,
            bundle::{Authorized, Bundle, OutPoint, TxIn},
            pq::ParameterSet,
        };

        const PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
        let params = crate::Document::parse(
            br#"{"encoding":"regtest","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#,
        )
        .unwrap();
        let path = std::env::temp_dir().join(format!("pq-history-{}.sqlite", uuid::Uuid::new_v4()));
        let mut db = WalletDb::for_path(
            &path,
            params,
            super::super::HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        )
        .unwrap();
        WalletMigrator::new().init_or_migrate(&mut db).unwrap();
        // As the bound wallet handle is configured.
        db.set_transparent_ledger_mode(
            zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
        );
        let seed = super::super::pq_address::seed_from_mnemonic(
            SecretVec::new(PHRASE.into()),
            SecretVec::new(vec![]),
        )
        .unwrap();
        let birthday =
            AccountBirthday::from_parts(ChainState::empty(1.into(), BlockHash([0; 32])), None);
        let (account, _) = db
            .create_account_from_new_seed("pq", &seed, &birthday, None)
            .unwrap();
        db.update_chain_tip(10.into()).unwrap();
        let issued = super::super::pq_address::issue(&mut db, account, &seed, true).unwrap();
        let address = issued["address"].as_str().unwrap().to_owned();
        let (_, _, ua) = unified::Address::decode(&address).unwrap();
        let commitment = ua
            .items()
            .into_iter()
            .find_map(|r| match r {
                unified::Receiver::PqTransparent(pq) => Some(*pq.commitment()),
                _ => None,
            })
            .expect("bonsai receiver");

        // Upstream's own v7 constructor: one PQ output of 5000 zatoshis to the receiver.
        let tx =
            TransactionData::<zcash_primitives::transaction::Authorized>::from_parts_v7_with_pq(
                BranchId::Nu8,
                0,
                20.into(),
                Some(Bundle {
                    vin: vec![TxIn::from_parts(
                        OutPoint::new([1; 32], 0),
                        Script::default(),
                        u32::MAX,
                    )],
                    vout: vec![],
                    authorization: Authorized,
                }),
                None,
                None,
                None,
                V7Fields::default(),
                Some(PqParts::from_parts(
                    vec![],
                    vec![PqTxOut::new(
                        Zatoshis::const_from_u64(5000),
                        ParameterSet::Bonsai,
                        commitment,
                    )],
                )),
            )
            .unwrap()
            .freeze()
            .unwrap();
        let mut raw = vec![];
        tx.write(&mut raw).unwrap();
        let mined = 6u64;

        // The host: answers exactly what upstream asks, over a 10-block regtest chain.
        let block = |h: u64| {
            json!({"height": h, "hash": hex::encode([h as u8; 32]),
            "prevHash": hex::encode([h.saturating_sub(1) as u8; 32])})
        };
        let asked = RefCell::new(vec![]);
        let sync_all = |db: &mut WalletDb<Connection, _, _, _>| {
            let mut replies: HashMap<String, Value> = HashMap::new();
            for _ in 0..64 {
                let out =
                    sync(db, account, replies.clone(), ConfirmationsPolicy::default()).unwrap();
                if out["status"] != "needs" {
                    return out;
                }
                for r in out["requests"].as_array().unwrap() {
                    let id = r["id"].as_str().unwrap().to_owned();
                    asked
                        .borrow_mut()
                        .push(r["method"].as_str().unwrap().to_owned());
                    let answer = match r["method"].as_str().unwrap() {
                        "getLightdInfo" => {
                            json!({"pqTransparentSupport": true, "chainName": "regtest"})
                        }
                        "getBlock" => block(r["height"].as_u64().unwrap()),
                        "getBlockRange" => (r["start"].as_u64().unwrap()
                            ..=r["end"].as_u64().unwrap())
                            .map(block)
                            .collect(),
                        "getTaddressTransactions" => {
                            let (s, e) = (r["start"].as_u64().unwrap(), r["end"].as_u64().unwrap());
                            if r["address"] == address.as_str() && (s..=e).contains(&mined) {
                                json!([{"height": mined, "data": hex::encode(&raw)}])
                            } else {
                                json!([])
                            }
                        }
                        m => panic!("unexpected request {m}"),
                    };
                    replies.insert(id, answer);
                }
            }
            panic!("discovery did not converge");
        };
        let first = sync_all(&mut db);
        assert_eq!(first["status"], "complete", "{first}");
        assert_eq!(first["balance"]["total"], "5000", "{first}");
        let history = first["history"].as_array().unwrap();
        assert_eq!(history.len(), 1, "{first}");
        assert_eq!(history[0]["txid"], tx.txid().to_string());
        assert_eq!(history[0]["value"], "5000");
        assert_eq!(history[0]["minedHeight"], mined);
        assert!(
            asked
                .borrow()
                .iter()
                .any(|m| m == "getTaddressTransactions")
        );

        let again = sync_all(&mut db);
        assert_eq!(again["status"], "complete");
        assert_eq!(again["history"], first["history"], "re-sync adds nothing");
        assert_eq!(again["balance"]["total"], "5000");
        let stored = read(&mut db, account, ConfirmationsPolicy::default()).unwrap();
        assert_eq!(stored["history"], first["history"]);
        // #453 regression: the wallet's configured confirmations govern spendability. The
        // receipt has 5 confirmations: enough for the SDK default (3/3), not for upstream's
        // default untrusted 10.
        assert_eq!(stored["balance"]["spendable"], "0", "{stored}");
        let configured = confirmations(&json!({"confirmations":
            {"trusted": 3, "untrusted": 3, "allowZeroConfirmationShielding": false}}))
        .unwrap();
        let stored = read(&mut db, account, configured).unwrap();
        assert_eq!(stored["balance"]["spendable"], "5000", "{stored}");
        for bad in [
            json!({"confirmations": {"trusted": 0, "untrusted": 3, "allowZeroConfirmationShielding": false}}),
            json!({"confirmations": {"trusted": 3, "untrusted": 3}}),
            json!({"confirmations": {"trusted": 3, "untrusted": 3, "allowZeroConfirmationShielding": false, "x": 1}}),
        ] {
            assert_eq!(confirmations(&bad).unwrap_err().0, "INVALID_ARGUMENT");
        }

        // #455 I10: discovery and its stored read take one account precondition, and an
        // account that cannot hold PQ keys is unsupported, never a protocol or storage
        // fault (it used to fail PROTOCOL_MISMATCH, which invalidates the runtime).
        let unknown = AccountUuid::from_uuid(uuid::Uuid::nil());
        let viewing = {
            use zcash_client_backend::data_api::{Account, AccountPurpose};
            let usk = zcash_keys::keys::UnifiedSpendingKey::from_seed(
                db.params(),
                &[7; 32],
                zip32::AccountId::ZERO,
            )
            .unwrap();
            db.import_account_ufvk(
                "view",
                &usk.to_unified_full_viewing_key(),
                &birthday,
                AccountPurpose::ViewOnly,
                None,
            )
            .unwrap()
            .id()
        };
        let info = HashMap::from([(
            "info".to_owned(),
            json!({"pqTransparentSupport": true, "chainName": "regtest"}),
        )]);
        for (who, tag) in [
            (unknown, "ACCOUNT_NOT_FOUND"),
            (viewing, "SIGNER_CAPABILITY_MISMATCH"),
        ] {
            let policy = ConfirmationsPolicy::default();
            assert_eq!(sync(&mut db, who, info.clone(), policy).unwrap_err().0, tag);
            assert_eq!(read(&mut db, who, policy).unwrap_err().0, tag);
        }
        // The capable account is untouched by those refusals.
        assert_eq!(sync_all(&mut db)["status"], "complete");

        // #455 I11: a rewind below the receipt's block withdraws coverage, and the stored
        // read stops reporting the receipt's former mining (and any spend) until a sync
        // covers the tip again; the rescan then finds it once more.
        // Nothing is scanned locally here, so this is the rewind that keeps indexed
        // receivers' coverage honest above the scanned range.
        db.rewind_to_chain_state(
            ChainState::empty((mined as u32 - 1).into(), BlockHash([5; 32])),
            std::collections::HashSet::new(),
        )
        .unwrap();
        let rewound = read(&mut db, account, ConfirmationsPolicy::default()).unwrap();
        assert_eq!(rewound, json!({"balance": null, "history": []}), "{rewound}");
        let rescanned = sync_all(&mut db);
        assert_eq!(rescanned["status"], "complete", "{rescanned}");
        assert_eq!(rescanned["history"], first["history"]);
        assert_eq!(
            read(&mut db, account, ConfirmationsPolicy::default()).unwrap()["history"],
            first["history"]
        );
        drop(db);
        std::fs::remove_file(&path).ok();
    }
}
