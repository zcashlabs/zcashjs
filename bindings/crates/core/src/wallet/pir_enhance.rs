//! Enhance PIR (#88): completing Ironwood notes by retrieving encrypted output data by
//! tree position, without telling the server which transactions are the wallet's.
//!
//! Only the native and WASI engines carry it: the Enhance client reads
//! `std::time::Instant`, which `wasm32-unknown-unknown` cannot provide.
//!
//! The host drives a pass in phases, so no database handle is held across a request:
//!
//! 1. `pir_enhance_mode` turns private enhancement on for this session: protected
//!    Ironwood transactions then never go to lightwalletd, only to PIR.
//! 2. `pir_enhance_manifest` (task) fetches the server's manifest.
//! 3. `pir_enhance_accept` checks it against the wallet's own scanned chain and collects
//!    the wallet's private work.
//! 4. `pir_enhance_query` (task) queries every position under the client's cover policy.
//! 5. `pir_enhance_apply` maps each record back to its requests and applies them.
//!
//! The protocol is `zakura-pir-client`'s and `zakura-client-sqlite`'s, used whole.

use super::accounts::{Failure, Result, fields, string};
use super::pir::{Outcome, now, start};
use super::pir_bridge::{Answer, Exchange, Task};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use zakura_pir_client::enhance::{
    ClientError, ClientResourceLimits, EnhanceRecord,
    transport::{
        Client, MAX_MANIFEST_BYTES, MAX_SESSION_BYTES, PendingClient, Request, ResponseBody,
        Transport,
    },
    wallet::{Acceptance, PreparedWork, acceptance},
};
use zcash_client_backend::data_api::enhance_pir::{
    EnhancePirRead, EnhancePirWork, EnhancePirWrite, EnhancementMode, TransactionEnhancementWork,
};

/// Rows one shard setup may cover, and cached setups; the client's own defaults.
const LIMITS: ClientResourceLimits = ClientResourceLimits::new(1 << 20);

#[derive(Clone, Default)]
struct HostTransport(Rc<RefCell<Option<Exchange>>>);

impl Transport for HostTransport {
    fn execute(
        &self,
        request: Request,
    ) -> impl Future<Output = std::result::Result<ResponseBody, ClientError>> {
        let exchange = self.0.borrow().clone();
        async move {
            let exchange = exchange.ok_or_else(|| ClientError::Response("no task".into()))?;
            let method = match request.method {
                zakura_pir_client::enhance::transport::Method::Get => "GET",
                zakura_pir_client::enhance::transport::Method::Post => "POST",
            };
            let mut collector = request.response_body();
            // The host may collect no more than the protocol allows: a manifest's own bound,
            // otherwise a session's (the largest response); the collector checks the exact one.
            let limit = if request.url.ends_with("/init") {
                MAX_MANIFEST_BYTES
            } else {
                MAX_SESSION_BYTES
            };
            match exchange
                .request(method, request.url.clone(), request.body.clone(), limit)
                .await
            {
                Answer::Body(bytes) => {
                    collector.extend(&bytes)?;
                    Ok(collector.finish())
                }
                Answer::Status(status) => Err(ClientError::HttpStatus(status)),
                Answer::Unavailable => Err(ClientError::Transport("request failed".into())),
            }
        }
    }
}

/// A query task's result, held for the apply step.
type Records = std::result::Result<Vec<EnhanceRecord>, ClientError>;

#[derive(Default)]
struct Pass {
    transport: HostTransport,
    /// Set while one of this pass's tasks runs: they share the pass's transport.
    busy: Rc<std::cell::Cell<bool>>,
    pending: Rc<RefCell<Option<PendingClient>>>,
    client: Rc<RefCell<Option<Client>>>,
    work: Option<Rc<PreparedWork>>,
    records: Rc<RefCell<Option<Records>>>,
    positions: Vec<u64>,
}

thread_local! {
    static PASSES: RefCell<BTreeMap<u32, Pass>> = const { RefCell::new(BTreeMap::new()) };
}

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

fn client_error(e: &ClientError) -> &'static str {
    match e {
        ClientError::HttpStatus(410) => "PIR_REVISION",
        // Refusals, transport failures and cancellations say nothing about the content.
        ClientError::HttpStatus(_) | ClientError::Transport(_) | ClientError::Cancelled => {
            "TRANSPORT_ERROR"
        }
        ClientError::Row(inner) => client_error(inner),
        _ => "PIR_PROTOCOL",
    }
}

pub(super) fn execute(generation: u32, operation: &str, input: &Value) -> Result<Value> {
    match operation {
        "pir_enhance_mode" => {
            fields(input, &["private"])?;
            let private = input
                .get("private")
                .and_then(Value::as_bool)
                .ok_or(Failure::from("INVALID_ARGUMENT"))?;
            with_wallet(generation, |active| {
                active.wallet.set_enhancement_mode(if private {
                    EnhancementMode::PrivateIronwood
                } else {
                    EnhancementMode::Standard
                });
                Ok(Value::Null)
            })
        }
        "pir_enhance_manifest" => {
            fields(input, &["origin", "nowMs"])?;
            let (origin, now_ms) = (string(input, "origin")?.to_owned(), now(input)?);
            let (transport, pending, busy) = PASSES.with(|passes| {
                let mut passes = passes.borrow_mut();
                let pass = passes.entry(generation).or_default();
                if pass.busy.get() {
                    return Err(Failure::from("STORAGE_BUSY"));
                }
                *pass = Pass::default();
                let busy = super::pir_receiver::Busy::take(&pass.busy)?;
                Ok((pass.transport.clone(), pass.pending.clone(), busy))
            })?;
            start(
                generation,
                Task::new(move |exchange: Exchange| async move {
                    let _busy = busy;
                    transport.0.replace(Some(exchange));
                    let client = PendingClient::fetch(&transport, &origin)
                        .await
                        .map_err(|e| client_error(&e).to_string())?;
                    let height = client.manifest().anchor_height;
                    pending.replace(Some(client));
                    Ok(json!({"anchorHeight": height}))
                }),
                now_ms,
            )
        }
        "pir_enhance_accept" => {
            fields(input, &[])?;
            let pending = PASSES
                .with(|passes| {
                    passes
                        .borrow_mut()
                        .get_mut(&generation)
                        .and_then(|p| p.pending.borrow_mut().take())
                })
                .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
            let (verdict, work) = with_wallet(generation, |active| {
                let params = active.wallet.params().clone();
                let verdict = acceptance(&active.wallet, pending.manifest(), &params, LIMITS)
                    .map_err(Failure::from)?;
                let work: Vec<EnhancePirWork> = active
                    .wallet
                    .transaction_enhancement_work()
                    .map_err(Failure::from)?
                    .into_iter()
                    .filter_map(|w| match w {
                        TransactionEnhancementWork::Private(w) => Some(w),
                        _ => None,
                    })
                    .collect();
                Ok((verdict, work))
            })?;
            let accepted = match verdict {
                Ok(Acceptance::Accepted(accepted)) => accepted,
                Ok(Acceptance::WaitingForScanning) => {
                    return Ok(json!({"state":"waitingForScanning"}));
                }
                Ok(Acceptance::Mismatch) => return Ok(json!({"state":"mismatch"})),
                Err(e) => return Err(Failure(client_error(&e).into())),
            };
            let client = pending
                .accept(&accepted)
                .map_err(|e| Failure(client_error(&e).into()))?;
            let work = PreparedWork::new(work);
            let positions: Vec<u64> = work.positions().collect();
            let summary = json!({"state":"accepted","queries":positions.len(),"rediscover":work.rediscover.len(),"suspended":work.suspended});
            PASSES.with(|passes| {
                if let Some(pass) = passes.borrow_mut().get_mut(&generation) {
                    pass.client.replace(Some(client));
                    pass.work = Some(Rc::new(work));
                    pass.positions = positions;
                }
            });
            Ok(summary)
        }
        "pir_enhance_query" => {
            fields(input, &["nowMs"])?;
            let now_ms = now(input)?;
            let (transport, client, records, positions, busy) = PASSES.with(|passes| {
                let passes = passes.borrow();
                let pass = passes
                    .get(&generation)
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                let busy = super::pir_receiver::Busy::take(&pass.busy)?;
                Ok::<_, Failure>((
                    pass.transport.clone(),
                    pass.client.clone(),
                    pass.records.clone(),
                    pass.positions.clone(),
                    busy,
                ))
            })?;
            start(
                generation,
                Task::new(move |exchange: Exchange| async move {
                    let _busy = busy;
                    transport.0.replace(Some(exchange));
                    let mut owned = client
                        .borrow_mut()
                        .take()
                        .ok_or_else(|| "OPERATION_NOT_FOUND".to_string())?;
                    // Cover from the first position: the server cannot tell which rows are wanted.
                    let result = owned
                        .query_positions_with_cover(&transport, &positions, 0)
                        .await;
                    client.replace(Some(owned));
                    let outcome: Outcome = match &result {
                        Ok(found) => Ok(json!({"records": found.len()})),
                        Err(e) => Ok(json!({"error": client_error(e)})),
                    };
                    records.replace(Some(result));
                    outcome
                }),
                now_ms,
            )
        }
        "pir_enhance_apply" => {
            fields(input, &[])?;
            let (work, positions, result) = PASSES.with(|passes| {
                let mut passes = passes.borrow_mut();
                let pass = passes
                    .get_mut(&generation)
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                let result = pass
                    .records
                    .borrow_mut()
                    .take()
                    .ok_or(Failure::from("OPERATION_NOT_FOUND"))?;
                Ok::<_, Failure>((
                    pass.work
                        .clone()
                        .ok_or(Failure::from("OPERATION_NOT_FOUND"))?,
                    pass.positions.clone(),
                    result,
                ))
            })?;
            let records = match result {
                Ok(records) => records,
                Err(e) => return Ok(json!({"applied":0,"error":client_error(&e)})),
            };
            let mapped: Vec<_> = positions
                .iter()
                .zip(records)
                .flat_map(|(position, record)| {
                    work.map_record(*position, record).collect::<Vec<_>>()
                })
                .collect();
            if mapped.is_empty() {
                return Ok(json!({"applied":0}));
            }
            with_wallet(generation, |active| {
                let result = active
                    .wallet
                    .apply_ironwood_enhance_records(&mapped)
                    .map_err(Failure::from)?;
                Ok(json!({"applied": mapped.len(), "result": format!("{result:?}")}))
            })
        }
        "pir_enhance_end" => {
            fields(input, &[])?;
            PASSES.with(|passes| passes.borrow_mut().remove(&generation));
            Ok(Value::Null)
        }
        _ => Err("INVALID_ARGUMENT".into()),
    }
}

/// Drops a closing wallet session's pass.
pub(super) fn forget(generation: u32) {
    PASSES.with(|passes| passes.borrow_mut().remove(&generation));
}
