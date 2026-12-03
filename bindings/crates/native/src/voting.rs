//! Voting calls (feature `voting`), on the runtime's owner thread, where the
//! wallet domain and the voting databases live. Structured results are JSON;
//! byte strings in JSON are hex.

use std::sync::Arc;

use crate::wire::{Args, Value};
use zcashjs_bindings_voting::zcash_voting::{
    self, RouteResponse,
    prelude::{
        ChainSubmissionControl, HelperHealth, NoopRoundDriveReporter, RoundDrivePolicy,
        RoundDriveReporter, RoundHostContext,
    },
    wire::{RoundRunReportView, ShareTrackingPassReportView},
};
use zcashjs_bindings_voting::{config, drive, progress, round, route, session};

type Outcome = Result<Value, String>;

fn text(r: Result<String, String>) -> Outcome {
    r.map(Value::Str)
}

fn utf8(bytes: Option<&[u8]>) -> Result<Option<&str>, String> {
    bytes
        .map(|b| std::str::from_utf8(b).map_err(|_| "INVALID_ARGUMENT".to_string()))
        .transpose()
}

/// The vote servers named by the authenticated config, as chain endpoints.
fn chain_endpoints(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
) -> Result<Vec<String>, String> {
    let resolved = config::resolve(source, static_bytes, dynamic_bytes, Default::default())?;
    Ok(resolved
        .0
        .vote_servers
        .iter()
        .map(|s| s.url.clone())
        .collect())
}

thread_local! {
    // Voting databases opened for each wallet on this owner thread (#102).
    static BOUND: std::cell::RefCell<std::collections::HashMap<u32, Vec<u32>>> = Default::default();
}

/// Closes the voting databases opened for wallet `generation`, before its storage
/// closes. An encrypted wallet's voting database is only encrypted while the wallet's
/// keys are registered; once the wallet closes, a still-open handle would write its
/// rollback journal in plaintext. Later calls on those handles get STALE_HANDLE.
pub fn close_for_wallet(generation: u32) {
    let handles = BOUND
        .with(|b| b.borrow_mut().remove(&generation))
        .unwrap_or_default();
    for handle in handles {
        let _ = session::close(handle);
    }
}

pub fn call(name: &str, a: &Args) -> Option<Outcome> {
    let r = match name {
        // (path, walletId, walletGeneration): an empty path is voting.db in the wallet's
        // directory, encrypted with the wallet's key when the wallet is encrypted.
        "voting_open" => a.check(3).and_then(|()| {
            let generation = a.opt_u32(2)?;
            let target = crate::storage::voting_database(generation, a.str(0)?)?;
            let handle = session::open(&target.open_as, a.str(1)?)?;
            if let Err(error) = crate::storage::voting_sealed(&target) {
                let _ = session::close(handle);
                return Err(error);
            }
            if let Some(generation) = generation {
                BOUND.with(|b| b.borrow_mut().entry(generation).or_default().push(handle));
            }
            Ok(Value::U32(handle))
        }),
        "voting_close" => a
            .check(1)
            .and_then(|()| session::close(a.u32(0)?).map(|()| Value::None)),
        // (database, network, source, staticConfig, dynamicConfig, roundId, roundResponse, roundName)
        "voting_round_ensure" => a.check(8).and_then(|()| {
            let network = session::network(a.str(1)?)?;
            let trusted =
                round::trusted_round(a.str(2)?, a.bytes(3)?, a.bytes(4)?, a.str(5)?, a.bytes(6)?)?;
            let database = session::database(a.u32(0)?)?;
            round::ensure(&database, network, &trusted, a.str(7)?).map(|()| Value::None)
        }),
        // (database, network, source, staticConfig, dynamicConfig, roundId, roundResponse, choicesJson)
        "voting_ballot" => a.check(8).and_then(|()| {
            let network = session::network(a.str(1)?)?;
            let (source, static_bytes, dynamic_bytes) = (a.str(2)?, a.bytes(3)?, a.bytes(4)?);
            let trusted =
                round::trusted_round(source, static_bytes, dynamic_bytes, a.str(5)?, a.bytes(6)?)?;
            text(drive::set_ballot(
                session::database(a.u32(0)?)?,
                network,
                chain_endpoints(source, static_bytes, dynamic_bytes)?,
                Arc::new(route::HostRoute::new(route::Offline)),
                round::binding(&trusted, network, None),
                a.str(7)?,
            ))
        }),
        "voting_eligibility" => a
            .check(3)
            .and_then(|()| text(session::eligibility(a.u32(0)?, a.u32(1)?, a.str(2)?))),
        "voting_setup_bundles" => a
            .check(3)
            .and_then(|()| text(session::setup_bundles(a.u32(0)?, a.u32(1)?, a.str(2)?))),
        "voting_prepare_delegation" => a.check(3).and_then(|()| {
            let (bundle, summary) = session::prepare_delegation(a.u32(0)?, a.u32(1)?, a.str(2)?)?;
            let mut summary: serde_json::Value =
                serde_json::from_str(&summary).map_err(|e| e.to_string())?;
            summary["bundle"] = bundle.into();
            Ok(Value::Str(summary.to_string()))
        }),
        // (database, network, source, staticConfig, dynamicConfig, roundId, roundResponse, hotkeySecret, contextJson)
        "voting_advance" => a.check(9).and_then(|()| advance(a)),
        // The same arguments (the hotkey unused): one pass of share tracking (#295).
        "voting_track_shares" => a.check(9).and_then(|()| track_shares(a)),
        _ => return None,
    };
    Some(r)
}

/// Optional per-run inputs from the host.
#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Context {
    #[serde(default)]
    now_seconds: Option<u64>,
    #[serde(default)]
    delegation: Option<Delegation>,
    /// This run's request channel, which the host polls with `voting_host_next` (#109).
    #[serde(default)]
    channel: String,
    /// Keep the run's events for the host to take with `voting_progress_next` (#295).
    #[serde(default)]
    progress: bool,
    /// Vote proofs (ZKP2, one per proposal) a vote batch proves at once (#295).
    #[serde(default)]
    max_proof_concurrency: Option<usize>,
}

/// Vote proofs proved at once unless the host asks for more: one. Each proof is
/// already multi-threaded and peaks near 220 MB, so more at once buys little
/// wall time on a phone and risks the OS ending the app for memory (#295).
const PROOF_CONCURRENCY: usize = 1;
/// zcash_voting's own ceiling for a batch.
const MAX_PROOF_CONCURRENCY: usize = 15;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Delegation {
    generation: u32,
    account_uuid: String,
    signer_token: u32,
    round_name: String,
    /// The `TreeState` protobuf at the snapshot height, hex.
    anchor_tree_state: String,
}

/// Runs the round driver on this owner thread over the polled host route;
/// JavaScript serves its requests through `voting_host_next` / `voting_host_reply`
/// meanwhile. Returns the driver's report as JSON.
fn advance(a: &Args) -> Outcome {
    let network_name = a.str(1)?;
    let network = session::network(network_name)?;
    let (source, static_bytes, dynamic_bytes) = (a.str(2)?, a.bytes(3)?, a.bytes(4)?);
    let trusted =
        round::trusted_round(source, static_bytes, dynamic_bytes, a.str(5)?, a.bytes(6)?)?;
    let context: Context = match a.str(8)? {
        "" => Context::default(),
        json => serde_json::from_str(json).map_err(|_| "INVALID_ARGUMENT")?,
    };
    let config: zcash_voting::config::ResolvedVotingConfig = serde_json::from_str(
        &config::resolve_dynamic(source, static_bytes, dynamic_bytes, None)?,
    )
    .map_err(|e| e.to_string())?;
    let servers: Vec<String> = config.vote_servers.iter().map(|s| s.url.clone()).collect();
    if context.channel.is_empty() || context.channel.len() > 64 {
        return Err("INVALID_ARGUMENT".into());
    }
    let channel = context.channel.clone();
    // Whatever the run leaves unanswered is dropped when it ends, never performed later.
    struct Close(String);
    impl Drop for Close {
        fn drop(&mut self) {
            route::close(&self.0);
        }
    }
    let _close = Close(channel.clone());
    let route = Arc::new(route::HostRoute::new(route::Queue::new(channel)));
    // The app's hotkey secret, once votes may be cast: bytes, never text, so the argument
    // (zeroed when the call's arguments drop) is its only copy outside the driver's (#300).
    let hotkey = a.opt_bytes(7)?;
    let delegation = match &context.delegation {
        Some(d) => Some(session::delegation_step_inputs(
            d.generation,
            a.u32(0)?,
            network_name,
            trusted.params.clone(),
            &d.round_name,
            &d.anchor_tree_state,
            &d.account_uuid,
            d.signer_token,
            hotkey,
            &config,
            Arc::clone(&route),
        )?),
        None => None,
    };
    let proofs = match context.max_proof_concurrency {
        None => PROOF_CONCURRENCY,
        Some(n @ 1..=MAX_PROOF_CONCURRENCY) => n,
        Some(_) => return Err("INVALID_ARGUMENT".into()),
    };
    let events: Box<dyn RoundDriveReporter> = if context.progress {
        Box::new(progress::Reporter::new(context.channel.clone()))
    } else {
        Box::new(NoopRoundDriveReporter {})
    };
    let (ceremony, vote_end) = (trusted.ceremony_phase_start, trusted.vote_end_time);
    let now = context.now_seconds;
    let helpers = servers.clone();
    let host = move || RoundHostContext {
        configured_helper_urls: helpers.clone(),
        now_seconds: now.unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        }),
        ceremony_start_seconds: (ceremony > 0).then_some(ceremony),
        vote_end_time_seconds: (vote_end > 0).then_some(vote_end),
        vote_tree_node_urls: helpers.clone(),
        delegation: delegation.clone(),
        chain_policy: Default::default(),
        max_proof_concurrency: proofs,
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .map_err(|e| e.to_string())?;
    let report = runtime.block_on(drive::advance_round(
        session::database(a.u32(0)?)?,
        network,
        servers,
        route,
        HelperHealth::default(),
        round::binding(&trusted, network, hotkey),
        host,
        RoundDrivePolicy::default(),
        &ChainSubmissionControl::new(1),
        events.as_ref(),
    ))?;
    let view = RoundRunReportView::try_from(report).map_err(|e| format!("{e:?}"))?;
    serde_json::to_string(&view)
        .map(Value::Str)
        .map_err(|e| e.to_string())
}

/// One pass of share tracking for the round (#295), serving its helper requests
/// through the host like [`advance`]. Returns `zcash_voting`'s pass report as JSON
/// (`next_delay_seconds`: when to run the next pass, absent when nothing is pending).
fn track_shares(a: &Args) -> Outcome {
    let (source, static_bytes, dynamic_bytes) = (a.str(2)?, a.bytes(3)?, a.bytes(4)?);
    let trusted =
        round::trusted_round(source, static_bytes, dynamic_bytes, a.str(5)?, a.bytes(6)?)?;
    let context: Context = serde_json::from_str(a.str(8)?).map_err(|_| "INVALID_ARGUMENT")?;
    if context.channel.is_empty() || context.channel.len() > 64 {
        return Err("INVALID_ARGUMENT".into());
    }
    struct Close(String);
    impl Drop for Close {
        fn drop(&mut self) {
            route::close(&self.0);
        }
    }
    let _close = Close(context.channel.clone());
    let route = Arc::new(route::HostRoute::new(route::Queue::new(
        context.channel.clone(),
    )));
    let now = context.now_seconds.unwrap_or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    });
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .map_err(|e| e.to_string())?;
    let report = runtime.block_on(drive::track_shares(
        session::database(a.u32(0)?)?,
        route,
        chain_endpoints(source, static_bytes, dynamic_bytes)?,
        &trusted.params.vote_round_id,
        now,
        (trusted.vote_end_time > 0).then_some(trusted.vote_end_time),
    ))?;
    serde_json::to_string(&ShareTrackingPassReportView::from(report))
        .map(Value::Str)
        .map_err(|e| e.to_string())
}

/// Calls JavaScript makes on its own thread while the driver runs.
pub fn stateless(name: &str, a: &Args) -> Option<Outcome> {
    let r = match name {
        // Pure functions of their inputs: callable on runtime 0 and on owners.
        // Pure functions of their inputs: callable on runtime 0 and on owners.
        "voting_config_static" => a.check(2).and_then(|()| text(config::resolve_static(a.str(0)?, a.bytes(1)?))),
        "voting_config_resolve" => a.check(4).and_then(|()| {
            text(config::resolve_dynamic(a.str(0)?, a.bytes(1)?, a.bytes(2)?, utf8(a.opt_bytes(3)?)?))
        }),
        "voting_round_trusted" => a.check(5).and_then(|()| {
            text(round::trusted_round_json(a.str(0)?, a.bytes(1)?, a.bytes(2)?, a.str(3)?, a.bytes(4)?))
        }),
        // (source, staticConfig, dynamicConfig, roundList, nowSeconds) -> JSON [{roundId, round}] (#298)
        "voting_open_rounds" => a.check(5).and_then(|()| {
            text(round::open_rounds_json(a.str(0)?, a.bytes(1)?, a.bytes(2)?, a.bytes(3)?, a.u32(4)?.into()))
        }),
        // Round building (#95). (treeState) -> JSON {height, snapshotBlockhash, ncRoot}
        "voting_round_anchor" => a
            .check(1)
            .and_then(|()| text(zcashjs_bindings_voting::builder::anchor_from_tree_state(a.bytes(0)?))),
        // (encodedProposals) -> hex SHA-256
        "voting_round_proposals_hash" => a.check(1).and_then(|()| {
            Ok(Value::Str(zcashjs_bindings_voting::builder::proposals_hash(a.str(0)?)))
        }),
        // (roundIdHex, eaPk, layoutJson, keyId, secret) -> JSON {entry, publicKey}
        "voting_round_attest" => a.check(5).and_then(|()| {
            text(zcashjs_bindings_voting::builder::attest_round(a.str(0)?, a.bytes(1)?, a.str(2)?, a.str(3)?, a.bytes(4)?))
        }),
        "voting_hotkey_generate" => a.check(1).and_then(|()| {
            let (secret, address) = session::generate_hotkey(a.str(0)?)?;
            Ok(Value::Str(serde_json::json!({ "secret": hex::encode(secret), "address": hex::encode(address) }).to_string()))
        }),
        // (channel) -> JSON {events: [RoundDriveEventView], dropped, ended} or none (#295)
        "voting_progress_next" => a.check(1).and_then(|()| Ok(progress::take(a.str(0)?).map_or(Value::None, Value::Str))),
        // (channel) -> JSON {id, method, url, headers, body (hex), timeoutMs, maxResponseBytes} or none
        "voting_host_next" => a.check(1).and_then(|()| Ok(match route::next_request(a.str(0)?) {
            Some((id, request)) => Value::Str(serde_json::json!({
                "id": id, "method": request.method, "url": request.url, "headers": request.headers,
                "body": hex::encode(&request.body), "timeoutMs": request.timeout_ms, "maxResponseBytes": request.max_response_bytes,
            }).to_string()),
            None => Value::None,
        })),
        // (channel, id, replyJson): {status, headers, body (hex)} or {failure: "before"|"after"|"read", message}
        "voting_host_reply" => a.check(3).and_then(|()| {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Reply { status: Option<u16>, #[serde(default)] headers: Vec<(String, String)>, #[serde(default)] body: String, failure: Option<String>, #[serde(default)] message: String }
            let id: u64 = a.str(1)?.parse().map_err(|_| "INVALID_ARGUMENT")?;
            let reply: Reply = serde_json::from_str(a.str(2)?).map_err(|_| "INVALID_ARGUMENT")?;
            let outcome = match (reply.failure.as_deref(), reply.status) {
                (None, Some(status)) => Ok(RouteResponse { status, headers: reply.headers, body: hex::decode(&reply.body).map_err(|_| "INVALID_ARGUMENT")? }),
                (Some("before"), None) => Err(route::HostFailure::BeforeDispatch(reply.message)),
                (Some("after"), None) => Err(route::HostFailure::AfterDispatch(reply.message)),
                (Some("read"), None) => Err(route::HostFailure::ResponseRead(reply.message)),
                _ => return Err("INVALID_ARGUMENT".into()),
            };
            Ok(Value::Bool(route::reply(a.str(0)?, id, outcome)))
        }),
        _ => return None,
    };
    Some(r)
}
