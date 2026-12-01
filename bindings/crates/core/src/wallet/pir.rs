//! Private wallet retrieval over PIR (#88), driven by the host through
//! [`super::pir_bridge`]. The PIR clients are Zakura's `zakura-pir-client`, used whole.
//!
//! Status: a transaction's chain status without telling a server which transaction.
//! The anchor verifier is built from the wallet's own scanned blocks before the task
//! starts, so the database is never held while the task waits on the network.

use super::accounts::{Failure, Result, fields, string};
use super::pir_bridge::{Answer, Exchange, Step, Task};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use zakura_pir_client::status::{
    self, AcceptedAnchors, LocalCoverageContext, Observation,
    transport::{PendingClient, Transport},
};
use zcash_client_backend::data_api::WalletRead;

/// Scanned blocks a manifest anchor may name: a server's anchor trails its tip by a
/// little, and the wallet's own tip may trail the chain.
const ANCHOR_WINDOW: u32 = 1000;
const MAX_TASKS: usize = 16;

type Clock = Box<dyn Fn() -> u64 + Send + Sync>;
pub(super) type Outcome = std::result::Result<Value, String>;

/// Tasks by id, with the wallet generation that started each.
type TaskTable = BTreeMap<u32, (u32, Task<Outcome>)>;

thread_local! {
    /// Tasks by id, each bound to the wallet generation that started it.
    static TASKS: RefCell<(u32, TaskTable)> = const { RefCell::new((0, BTreeMap::new())) };
}

/// The status client's transport: every request goes to the host.
struct HostTransport(Exchange);

async fn fetch(
    exchange: &Exchange,
    method: &'static str,
    url: &str,
    body: Vec<u8>,
    max: usize,
) -> std::result::Result<Vec<u8>, status::Error> {
    match exchange.request(method, url.to_owned(), body, max).await {
        Answer::Body(bytes) if bytes.len() <= max => Ok(bytes),
        Answer::Body(_) => Err(status::Error::Malformed),
        Answer::Status(_) | Answer::Unavailable => Err(status::Error::Unavailable),
    }
}

impl Transport for HostTransport {
    fn get(
        &self,
        url: &str,
        max_bytes: usize,
    ) -> impl Future<Output = std::result::Result<Vec<u8>, status::Error>> + Send {
        let (exchange, url) = (self.0.clone(), url.to_owned());
        async move { fetch(&exchange, "GET", &url, vec![], max_bytes).await }
    }
    fn post(
        &self,
        url: &str,
        body: Vec<u8>,
        max_bytes: usize,
    ) -> impl Future<Output = std::result::Result<Vec<u8>, status::Error>> + Send {
        let (exchange, url) = (self.0.clone(), url.to_owned());
        async move { fetch(&exchange, "POST", &url, body, max_bytes).await }
    }
}

fn status_error(e: status::Error) -> String {
    match e {
        status::Error::Unavailable => "TRANSPORT_ERROR",
        status::Error::Stale => "PIR_STALE",
        // Never the wallet-invariant PROTOCOL_MISMATCH tag: a bad server must not close the wallet.
        _ => "PIR_PROTOCOL",
    }
    .into()
}

fn observation(o: Observation) -> Value {
    match o {
        Observation::NotFound => json!({"state":"notFound"}),
        Observation::Mempool => json!({"state":"mempool"}),
        Observation::Mined(height) => json!({"state":"mined","height":height}),
        Observation::Forked => json!({"state":"forked"}),
    }
}

fn txid(input: &Value) -> Result<[u8; 32]> {
    let text = string(input, "txid")?;
    let mut bytes: [u8; 32] = hex::decode(text)
        .ok()
        .filter(|_| {
            text.len() == 64
                && text
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .and_then(|b| b.try_into().ok())
        .ok_or(Failure::from("INVALID_ARGUMENT"))?;
    bytes.reverse(); // display order to internal order
    Ok(bytes)
}

fn optional_height(input: &Value, key: &str) -> Result<Option<u32>> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|h| u32::try_from(h).ok())
            .map(Some)
            .ok_or(Failure::from("INVALID_ARGUMENT")),
    }
}

/// The wallet's own scanned blocks near its tip, and its network identity.
fn anchors(generation: u32) -> Result<AcceptedAnchors> {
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
        active
            .wallet
            .transactionally_with_extension(|db, ext| -> Result<AcceptedAnchors> {
                let genesis: Vec<u8> = ext.query_row(
                    "SELECT genesis FROM ext_wallet_storage WHERE id=1",
                    [],
                    |r| r.get(0),
                )?;
                let network: [u8; 32] = genesis
                    .try_into()
                    .map_err(|_| Failure::from("STORAGE_ERROR"))?;
                let tip = db
                    .block_max_scanned()?
                    .map(|b| u32::from(b.block_height()))
                    .ok_or(Failure::from("SYNC_REQUIRED"))?;
                let mut known = Vec::new();
                for height in tip.saturating_sub(ANCHOR_WINDOW)..=tip {
                    if let Some(hash) = db.get_block_hash(height.into())? {
                        known.push((height, hash.0));
                    }
                }
                Ok(AcceptedAnchors { network, known })
            })
    })
}

fn answers(input: &Value) -> Result<Vec<(u64, Answer)>> {
    let list = input
        .get("answers")
        .and_then(Value::as_array)
        .ok_or(Failure::from("INVALID_ARGUMENT"))?;
    list.iter()
        .map(|a| {
            fields(a, &["id", "body", "status", "unavailable"])?;
            let id = a
                .get("id")
                .and_then(Value::as_u64)
                .ok_or(Failure::from("INVALID_ARGUMENT"))?;
            let answer = if let Some(body) = a.get("body").and_then(Value::as_str) {
                Answer::Body(hex::decode(body).map_err(|_| Failure::from("INVALID_ARGUMENT"))?)
            } else if let Some(status) = a.get("status").and_then(Value::as_u64) {
                Answer::Status(
                    u16::try_from(status).map_err(|_| Failure::from("INVALID_ARGUMENT"))?,
                )
            } else {
                Answer::Unavailable
            };
            Ok((id, answer))
        })
        .collect()
}

fn project(task: u32, step: std::result::Result<Step<Outcome>, &'static str>) -> Result<Value> {
    match step.map_err(Failure::from)? {
        Step::Requests(requests) => Ok(
            json!({"task":task,"requests":requests.into_iter().map(|r| json!({
            "id":r.id,"method":r.method,"url":r.url,"body":hex::encode(r.body),"maxBytes":r.max_bytes,
        })).collect::<Vec<_>>()}),
        ),
        Step::Done(Ok(value)) => Ok(json!({"task":task,"done":value})),
        Step::Done(Err(code)) => Err(Failure(code)),
    }
}

pub(super) fn start(generation: u32, task: Task<Outcome>, now_ms: u64) -> Result<Value> {
    TASKS.with(|tasks| {
        let mut tasks = tasks.borrow_mut();
        // The cap is per wallet session, so one session's abandoned tasks never block another's.
        if tasks.1.values().filter(|(g, _)| *g == generation).count() >= MAX_TASKS {
            return Err("RESOURCE_LIMIT".into());
        }
        tasks.0 = tasks.0.wrapping_add(1).max(1);
        let id = tasks.0;
        tasks.1.insert(id, (generation, task));
        let step = tasks.1.get_mut(&id).unwrap().1.step(vec![], now_ms);
        if !matches!(step, Ok(Step::Requests(_))) {
            tasks.1.remove(&id);
        }
        project(id, step)
    })
}

/// One status observation: fetch the manifest, accept it against the wallet's own
/// anchors, fetch the session, and query.
fn status_task(
    origin: String,
    txid: [u8; 32],
    coverage: LocalCoverageContext,
    verifier: AcceptedAnchors,
) -> Task<Outcome> {
    Task::new(move |exchange: Exchange| async move {
        let transport = HostTransport(exchange.clone());
        let clock: Clock = Box::new(move || exchange.now_ms());
        let pending = PendingClient::fetch(&transport, &origin, clock)
            .await
            .map_err(status_error)?;
        let client = pending
            .accept(&transport, &verifier)
            .await
            .map_err(status_error)?;
        client
            .observe(&transport, &txid, coverage)
            .await
            .map(observation)
            .map_err(status_error)
    })
}

pub(super) fn now(input: &Value) -> Result<u64> {
    input
        .get("nowMs")
        .and_then(Value::as_u64)
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or(Failure::from("INVALID_ARGUMENT"))
}

fn execute(generation: u32, operation: &str, input: &Value) -> Result<Value> {
    match operation {
        "pir_status_start" => {
            fields(
                input,
                &[
                    "origin",
                    "txid",
                    "earliestInclusion",
                    "requiredThrough",
                    "nowMs",
                ],
            )?;
            let origin = string(input, "origin")?.to_owned();
            let txid = txid(input)?;
            let coverage = LocalCoverageContext {
                earliest_possible_inclusion: optional_height(input, "earliestInclusion")?,
                required_through: optional_height(input, "requiredThrough")?,
            };
            let verifier = anchors(generation)?;
            let now_ms = now(input)?;
            start(
                generation,
                status_task(origin, txid, coverage, verifier),
                now_ms,
            )
        }
        "pir_task_step" => {
            fields(input, &["task", "answers", "nowMs"])?;
            let id = input
                .get("task")
                .and_then(Value::as_u64)
                .and_then(|t| u32::try_from(t).ok())
                .ok_or(Failure::from("INVALID_ARGUMENT"))?;
            let (answers, now_ms) = (answers(input)?, now(input)?);
            TASKS.with(|tasks| {
                let mut tasks = tasks.borrow_mut();
                let (owner, task) = tasks
                    .1
                    .get_mut(&id)
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                if *owner != generation {
                    return Err("OPERATION_NOT_FOUND".into());
                }
                let step = task.step(answers, now_ms);
                if !matches!(step, Ok(Step::Requests(_))) {
                    tasks.1.remove(&id);
                }
                project(id, step)
            })
        }
        "pir_task_cancel" => {
            fields(input, &["task"])?;
            let id = input
                .get("task")
                .and_then(Value::as_u64)
                .and_then(|t| u32::try_from(t).ok())
                .ok_or(Failure::from("INVALID_ARGUMENT"))?;
            TASKS.with(|tasks| {
                let mut tasks = tasks.borrow_mut();
                if tasks
                    .1
                    .get(&id)
                    .is_some_and(|(owner, _)| *owner == generation)
                {
                    tasks.1.remove(&id);
                }
            });
            Ok(Value::Null)
        }
        _ => super::pir_receiver::execute(generation, operation, input),
    }
}

/// Drops every task, round and pass of a closing wallet session.
pub(crate) fn forget(generation: u32) {
    TASKS.with(|tasks| {
        tasks
            .borrow_mut()
            .1
            .retain(|_, (owner, _)| *owner != generation)
    });
    super::pir_receiver::forget(generation);
    #[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
    super::pir_enhance::forget(generation);
}

/// `pir_status_start`, `pir_task_step` and `pir_task_cancel` (see the module docs).
pub fn pir_call(
    generation: u32,
    operation: &str,
    input: &str,
) -> std::result::Result<String, String> {
    if input.len() > 16 * 1024 * 1024 {
        return Err("RESOURCE_LIMIT".into());
    }
    let value: Value = serde_json::from_str(input).map_err(|_| "INVALID_ARGUMENT".to_string())?;
    execute(generation, operation, &value)
        .map(|v| v.to_string())
        .map_err(|e| e.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use zakura_pir_client::status::{Manifest, PROTOCOL};

    const SESSION_LEN: usize = 44_544; // two 29-bit masks per column (upstream's own vector)

    fn manifest(public: &[u8]) -> Manifest {
        Manifest {
            protocol: PROTOCOL.into(),
            network: [1; 32],
            salt: [2; 32],
            generation: 1,
            recovery_epoch: 0,
            coverage_start: 10,
            anchor_height: 20,
            anchor_hash: [3; 32],
            observed_ms: 1000,
            entries: 0,
            rows_digest: [4; 32],
            public_digest: Sha256::digest(public).into(),
        }
    }
    fn coverage() -> LocalCoverageContext {
        LocalCoverageContext {
            earliest_possible_inclusion: None,
            required_through: None,
        }
    }

    #[test]
    fn status_runs_through_the_host_and_maps_its_failures() {
        let public = vec![0u8; SESSION_LEN];
        let body = serde_json::to_vec(&manifest(&public)).unwrap();
        let verifier = AcceptedAnchors {
            network: [1; 32],
            known: vec![(19, [9; 32]), (20, [3; 32])],
        };
        let mut task = status_task("https://pir.example".into(), [7; 32], coverage(), verifier);
        let Ok(Step::Requests(r)) = task.step(vec![], 1000) else {
            panic!("manifest request")
        };
        assert_eq!(
            (r.len(), r[0].method, r[0].url.as_str()),
            (1, "GET", "https://pir.example/status/v1/init")
        );
        let Ok(Step::Requests(r)) = task.step(vec![(r[0].id, Answer::Body(body))], 1000) else {
            panic!("session request")
        };
        assert!(r[0].url.contains("/status/v1/session/"));
        assert_eq!(r[0].max_bytes, SESSION_LEN);
        let Ok(Step::Requests(r)) = task.step(vec![(r[0].id, Answer::Body(public))], 1000) else {
            panic!("query request")
        };
        assert_eq!(
            (r[0].method, r[0].url.as_str()),
            ("POST", "https://pir.example/status/v1/query")
        );
        assert!(!r[0].body.is_empty());
        // The server failing the query is a transport error, not an observation.
        assert_eq!(
            task.step(vec![(r[0].id, Answer::Status(503))], 1000)
                .unwrap(),
            Step::Done(Err("TRANSPORT_ERROR".into()))
        );
    }

    #[test]
    fn an_anchor_the_wallet_does_not_know_is_refused_before_the_session() {
        let public = vec![0u8; SESSION_LEN];
        let body = serde_json::to_vec(&manifest(&public)).unwrap();
        let verifier = AcceptedAnchors {
            network: [1; 32],
            known: vec![(20, [9; 32])],
        };
        let mut task = status_task("https://pir.example".into(), [7; 32], coverage(), verifier);
        let Ok(Step::Requests(r)) = task.step(vec![], 1000) else {
            panic!()
        };
        assert_eq!(
            task.step(vec![(r[0].id, Answer::Body(body))], 1000)
                .unwrap(),
            Step::Done(Err("PIR_PROTOCOL".into()))
        );
        // A plain-HTTP origin is refused outright.
        let mut insecure = status_task(
            "http://pir.example".into(),
            [7; 32],
            coverage(),
            AcceptedAnchors {
                network: [1; 32],
                known: vec![],
            },
        );
        assert_eq!(
            insecure.step(vec![], 1000).unwrap(),
            Step::Done(Err("PIR_PROTOCOL".into()))
        );
    }
}
