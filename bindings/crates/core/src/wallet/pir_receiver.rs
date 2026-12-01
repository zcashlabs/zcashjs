//! Receiver PIR (#88): recovering payments indexed under an account's one-time Ironwood
//! receivers without telling the server which receivers are the wallet's.
//!
//! The host drives one round in phases, each a short database step or a bridged network
//! task, so no database handle is held across a request:
//!
//! 1. `pir_receiver_enable` (once per account) turns recovery on.
//! 2. `pir_receiver_capture` (task) reads the server's inventory head and captures the
//!    inventory, checked against the wallet's own genesis.
//! 3. `pir_receiver_begin` accepts its publication for the account's queued work and
//!    lists the lookups now due.
//! 4. For each, `pir_receiver_lookup` (task) reads one bounded step, and
//!    `pir_receiver_record` commits it, or backs the lookup off, or records that the
//!    service needs a newer client.
//!
//! The protocol is `zakura-pir-client`'s and `zakura-client-sqlite`'s, used whole.

use super::accounts::{Failure, Result, fields, string};
use super::pir::{Outcome, now, start};
use super::pir_bridge::{Answer, Exchange, Task};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use zakura_pir_client::receiver::{
    lookup, publication,
    session::Error as ReceiverError,
    transport::{Inventories, InventoryClient, Transport},
};
use zcash_client_backend::data_api::one_time_ivk::restore::{LookupPage, LookupWork};
use zcash_client_sqlite::AccountUuid;

/// The receiver client's transport: requests go to whichever task is running.
#[derive(Clone, Default)]
struct HostTransport(Rc<RefCell<Option<Exchange>>>);

impl HostTransport {
    async fn fetch(
        &self,
        method: &'static str,
        url: &str,
        body: Vec<u8>,
        limit: usize,
    ) -> std::result::Result<Vec<u8>, ReceiverError> {
        let exchange = self
            .0
            .borrow()
            .clone()
            .ok_or_else(|| ReceiverError::Transport("no task".into()))?;
        match exchange.request(method, url.to_owned(), body, limit).await {
            Answer::Body(bytes) if bytes.len() <= limit => Ok(bytes),
            Answer::Body(_) => Err(ReceiverError::Malformed),
            // A gone session is the protocol's own signal to capture again.
            Answer::Status(410) => Err(ReceiverError::Revision),
            Answer::Status(status) => Err(ReceiverError::Transport(format!("HTTP {status}"))),
            Answer::Unavailable => Err(ReceiverError::Transport("unavailable".into())),
        }
    }
}

impl Transport for HostTransport {
    async fn get(&self, url: &str, limit: usize) -> std::result::Result<Vec<u8>, ReceiverError> {
        self.fetch("GET", url, vec![], limit).await
    }
    async fn post(
        &self,
        url: &str,
        body: Vec<u8>,
        limit: usize,
    ) -> std::result::Result<Vec<u8>, ReceiverError> {
        self.fetch("POST", url, body, limit).await
    }
}

/// Marks a round busy for as long as a task holds it, including a task that is dropped.
pub(super) struct Busy(Rc<std::cell::Cell<bool>>);
impl Busy {
    pub(super) fn take(flag: &Rc<std::cell::Cell<bool>>) -> Result<Self> {
        if flag.replace(true) {
            return Err("STORAGE_BUSY".into());
        }
        Ok(Self(flag.clone()))
    }
}
impl Drop for Busy {
    fn drop(&mut self) {
        self.0.set(false);
    }
}

/// One account's round in progress.
#[derive(Default)]
struct Round {
    transport: HostTransport,
    client: Option<Rc<InventoryClient<HostTransport>>>,
    /// Captured by the capture task (with its failure), consumed by `pir_receiver_begin`.
    captured: Rc<
        RefCell<
            Option<
                std::result::Result<
                    zakura_pir_client::receiver::inventory::Inventory,
                    ReceiverError,
                >,
            >,
        >,
    >,
    /// Set while one of this round's tasks runs: they share the round's transport.
    busy: Rc<std::cell::Cell<bool>>,
    works: Vec<LookupWork>,
    /// Each lookup task's result, by work index.
    pages: Rc<RefCell<BTreeMap<usize, std::result::Result<LookupPage, ReceiverError>>>>,
}

thread_local! {
    static ROUNDS: RefCell<BTreeMap<(u32, uuid::Uuid), Round>> = const { RefCell::new(BTreeMap::new()) };
}

fn account(input: &Value) -> Result<uuid::Uuid> {
    let text = string(input, "accountId")?;
    let id = uuid::Uuid::parse_str(text).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    if id.to_string() != text {
        return Err("INVALID_ARGUMENT".into());
    }
    Ok(id)
}

fn receiver_error(e: &ReceiverError) -> &'static str {
    match e {
        ReceiverError::Transport(_) => "TRANSPORT_ERROR",
        ReceiverError::Revision => "PIR_REVISION",
        ReceiverError::Unsupported => "PIR_UPGRADE_REQUIRED",
        _ => "PIR_PROTOCOL",
    }
}

/// Runs `f` with the open wallet for `generation`.
fn with_wallet<T>(generation: u32, f: impl FnOnce(&mut super::Active) -> Result<T>) -> Result<T> {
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
        f(active)
    })
}

fn genesis(generation: u32) -> Result<[u8; 32]> {
    with_wallet(generation, |active| {
        active
            .wallet
            .transactionally_with_extension(|_, ext| -> Result<[u8; 32]> {
                let genesis: Vec<u8> = ext.query_row(
                    "SELECT genesis FROM ext_wallet_storage WHERE id=1",
                    [],
                    |r| r.get(0),
                )?;
                genesis
                    .try_into()
                    .map_err(|_| Failure::from("STORAGE_ERROR"))
            })
    })
}

fn index(input: &Value) -> Result<usize> {
    input
        .get("index")
        .and_then(Value::as_u64)
        .map(|i| i as usize)
        .ok_or(Failure::from("INVALID_ARGUMENT"))
}

fn seconds(now_ms: u64) -> i64 {
    (now_ms / 1000) as i64
}

pub(super) fn execute(generation: u32, operation: &str, input: &Value) -> Result<Value> {
    match operation {
        "pir_receiver_enable" => {
            fields(input, &["accountId"])?;
            let id = AccountUuid::from_uuid(account(input)?);
            with_wallet(generation, |active| {
                active
                    .wallet
                    .enable_one_time_recovery(id)
                    .map_err(Failure::from)
            })?;
            Ok(Value::Null)
        }
        "pir_receiver_capture" => {
            fields(input, &["accountId", "origin", "nowMs"])?;
            let (id, origin, now_ms) = (
                account(input)?,
                string(input, "origin")?.to_owned(),
                now(input)?,
            );
            let genesis = genesis(generation)?;
            let (transport, captured, busy) = ROUNDS.with(|rounds| {
                let mut rounds = rounds.borrow_mut();
                let round = rounds.entry((generation, id)).or_default();
                let busy = Busy::take(&round.busy)?;
                round.client = None;
                round.works.clear();
                round.pages.borrow_mut().clear();
                Ok::<_, Failure>((round.transport.clone(), round.captured.clone(), busy))
            })?;
            start(
                generation,
                Task::new(move |exchange: Exchange| async move {
                    let _busy = busy;
                    transport.0.replace(Some(exchange));
                    let result = match Inventories::head(&origin, &transport, &genesis).await {
                        Ok(head) => Inventories::capture(&origin, &transport, head).await,
                        Err(e) => Err(e),
                    };
                    // Kept with its failure: begin records an Unsupported one as an upgrade.
                    let outcome: Outcome = match &result {
                        Ok(inventory) => Ok(
                            json!({"publicationEnd": u32::from(publication(inventory).end.height)}),
                        ),
                        Err(e) => Ok(json!({"error": receiver_error(e)})),
                    };
                    captured.replace(Some(result));
                    outcome
                }),
                now_ms,
            )
        }
        "pir_receiver_begin" => {
            fields(input, &["accountId", "origin", "complete", "nowMs"])?;
            let (id, origin, now_ms) = (
                account(input)?,
                string(input, "origin")?.to_owned(),
                now(input)?,
            );
            let complete = input
                .get("complete")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let (inventory, transport) = ROUNDS.with(|rounds| {
                let mut rounds = rounds.borrow_mut();
                let round = rounds
                    .get_mut(&(generation, id))
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                let inventory = round
                    .captured
                    .borrow_mut()
                    .take()
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                Ok::<_, Failure>((inventory, round.transport.clone()))
            })?;
            let account = AccountUuid::from_uuid(id);
            let inventory = match inventory {
                Ok(inventory) => inventory,
                // Any step returning Unsupported means the service needs a newer client.
                Err(ReceiverError::Unsupported) => {
                    with_wallet(generation, |active| {
                        active
                            .wallet
                            .require_one_time_upgrade(account)
                            .map_err(Failure::from)
                    })?;
                    return Ok(
                        json!({"enabled": true, "upgradeRequired": true, "lookups": 0, "awaitingAdmission": 0,
                        "waitsForRetry": false, "waitsForPublication": false}),
                    );
                }
                Err(e) => return Err(Failure(receiver_error(&e).into())),
            };
            let recovery = publication(&inventory);
            let end = recovery.end.height;
            let (accepted, status) = with_wallet(generation, |active| {
                // With no filter marker yet, the round must run a complete check.
                let before = active
                    .wallet
                    .one_time_recovery(account, seconds(now_ms), None)
                    .map_err(Failure::from)?;
                let complete = complete || before.filter_frontier.is_none();
                let accepted = active
                    .wallet
                    .begin_one_time_recovery(account, recovery, complete)
                    .map_err(Failure::from)?;
                let status = active
                    .wallet
                    .one_time_recovery(account, seconds(now_ms), Some(end))
                    .map_err(Failure::from)?;
                Ok((accepted, status))
            })?;
            // A refused publication (e.g. its end is past the wallet's scan) runs no lookups.
            if !accepted {
                return Ok(
                    json!({"enabled": status.enabled, "upgradeRequired": status.upgrade_required, "lookups": 0,
                    "awaitingAdmission": status.awaiting_admission, "waitsForRetry": status.waits_for_retry,
                    "waitsForPublication": true, "refused": true}),
                );
            }
            let client = Rc::new(InventoryClient::new(&origin, transport, inventory, false));
            let due = status.lookups.len();
            ROUNDS.with(|rounds| {
                if let Some(round) = rounds.borrow_mut().get_mut(&(generation, id)) {
                    round.client = Some(client);
                    round.works = status.lookups;
                }
            });
            Ok(json!({
                "enabled": status.enabled, "upgradeRequired": status.upgrade_required, "lookups": due,
                "awaitingAdmission": status.awaiting_admission,
                "waitsForRetry": status.waits_for_retry, "waitsForPublication": status.waits_for_publication,
            }))
        }
        "pir_receiver_lookup" => {
            fields(input, &["accountId", "index", "nowMs"])?;
            let (id, index, now_ms) = (account(input)?, index(input)?, now(input)?);
            let (client, work, pages, transport, busy) = ROUNDS.with(|rounds| {
                let rounds = rounds.borrow();
                let round = rounds
                    .get(&(generation, id))
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                let client = round
                    .client
                    .clone()
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                let work = round
                    .works
                    .get(index)
                    .cloned()
                    .ok_or(Failure::from("INVALID_ARGUMENT"))?;
                let busy = Busy::take(&round.busy)?;
                Ok::<_, Failure>((
                    client,
                    work,
                    round.pages.clone(),
                    round.transport.clone(),
                    busy,
                ))
            })?;
            start(
                generation,
                Task::new(move |exchange: Exchange| async move {
                    let _busy = busy;
                    transport.0.replace(Some(exchange));
                    let result = lookup(&client, &work).await;
                    let outcome: Outcome = match &result {
                        Ok(page) => Ok(json!({"records": page.records.len()})),
                        Err(e) => Ok(json!({"error": receiver_error(e)})),
                    };
                    pages.borrow_mut().insert(index, result);
                    outcome
                }),
                now_ms,
            )
        }
        "pir_receiver_record" => {
            fields(input, &["accountId", "index", "nowMs"])?;
            let (id, index, now_ms) = (account(input)?, index(input)?, now(input)?);
            let (work, page) = ROUNDS.with(|rounds| {
                let rounds = rounds.borrow();
                let round = rounds
                    .get(&(generation, id))
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                let work = round
                    .works
                    .get(index)
                    .cloned()
                    .ok_or(Failure::from("INVALID_ARGUMENT"))?;
                let page = round
                    .pages
                    .borrow_mut()
                    .remove(&index)
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                Ok::<_, Failure>((work, page))
            })?;
            let account = AccountUuid::from_uuid(id);
            with_wallet(generation, |active| match page {
                Ok(page) => match active.wallet.record_one_time_lookup(
                    account,
                    &work,
                    &page,
                    seconds(now_ms),
                ) {
                    Ok(accepted) => Ok(json!({"outcome": if accepted {"recorded"} else {"stale"}})),
                    // Server data the wallet's own checks refuse (a note that does not
                    // authenticate, a malformed page or witness): back the lookup off, as for
                    // any untrustworthy answer. It must never close the wallet.
                    Err(zcash_client_sqlite::error::SqliteClientError::InvalidOneTimeIvkInput(
                        _,
                    )) => {
                        active
                            .wallet
                            .defer_one_time_lookup(account, &work, seconds(now_ms))
                            .map_err(Failure::from)?;
                        Ok(json!({"outcome": "deferred"}))
                    }
                    Err(e) => Err(Failure::from(e)),
                },
                // The service needs a newer client: say so, and keep the work.
                Err(ReceiverError::Unsupported) => {
                    active
                        .wallet
                        .require_one_time_upgrade(account)
                        .map_err(Failure::from)?;
                    Ok(json!({"outcome": "upgradeRequired"}))
                }
                // The publication changed: the round captures again.
                Err(ReceiverError::Revision) => Ok(json!({"outcome": "recapture"})),
                // A failed request stays due without deferral.
                Err(ReceiverError::Transport(_)) => Ok(json!({"outcome": "retry"})),
                // An answer that failed its checks backs the lookup off.
                Err(_) => {
                    active
                        .wallet
                        .defer_one_time_lookup(account, &work, seconds(now_ms))
                        .map_err(Failure::from)?;
                    Ok(json!({"outcome": "deferred"}))
                }
            })
        }
        #[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
        op if op.starts_with("pir_enhance_") => super::pir_enhance::execute(generation, op, input),
        // Enhance reads std::time::Instant, which this target cannot provide.
        #[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
        op if op.starts_with("pir_enhance_") => Err("PIR_UNAVAILABLE".into()),
        "pir_receiver_end" => {
            fields(input, &["accountId"])?;
            let id = account(input)?;
            ROUNDS.with(|rounds| rounds.borrow_mut().remove(&(generation, id)));
            Ok(Value::Null)
        }
        _ => Err("INVALID_ARGUMENT".into()),
    }
}

/// Drops a closing wallet session's rounds.
pub(super) fn forget(generation: u32) {
    ROUNDS.with(|rounds| rounds.borrow_mut().retain(|(g, _), _| *g != generation));
}
