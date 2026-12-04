//! Voting calls (feature `voting`), on the runtime's owner thread, where the
//! wallet domain and the voting databases live. The round driver itself runs on
//! a thread of its own (#296), and on native targets performs its own HTTP
//! (src/http.rs, #346). Structured results are JSON; byte strings in JSON are hex.
//! Request and response bodies the host carries, and the hotkey, are bytes, never in
//! JSON (#346, #348).

use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::wire::{Args, Value};
use zcashjs_bindings_voting::zcash_voting::{
    self, RouteFuture, RouteHttp, RouteRequest, RouteResponse,
    prelude::{
        ChainSubmissionControl, HelperHealth, NoopRoundDriveReporter, RoundDrivePolicy,
        RoundDriveReporter, RoundHostContext,
    },
    wire::{RoundRunReportView, ShareTrackingPassReportView},
};
use zcashjs_bindings_voting::{config, drive, progress, round, route, session, stop::Stop, wake};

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
///
/// Drivers still running on those databases (detached ones included) are stopped
/// first, and this waits for them to end until `deadline` (#350): a proof in progress
/// is persisted first, so this can wait out one proof. A driver still running then is
/// left detached: its outcome is dropped when it ends, and it cannot write after the
/// wallet's keys are gone, because closing the wallet revokes them (`vfs::forget`),
/// which fails every later read, write and open of the encrypted files (#296, #297).
/// The wallet is then closed and can be reopened at once.
pub fn close_for_wallet(generation: u32, deadline: Instant) {
    let handles = BOUND
        .with(|b| b.borrow_mut().remove(&generation))
        .unwrap_or_default();
    stop_drives(&handles, Some(deadline));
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
            if let Err(error) = crate::storage::voting_sealed(&target).and_then(|()| {
                crate::storage::configure_voting(&target, &session::database(handle)?.conn())
            }) {
                let _ = session::close(handle);
                return Err(error);
            }
            if let Some(generation) = generation {
                BOUND.with(|b| b.borrow_mut().entry(generation).or_default().push(handle));
            }
            Ok(Value::U32(handle))
        }),
        // Detaches from the database's drivers instead of waiting out a proof (#366): each
        // keeps the database open until its proof in progress is persisted, then ends.
        "voting_close" => a.check(1).and_then(|()| {
            let handle = a.u32(0)?;
            stop_drives(&[handle], None);
            session::close(handle).map(|()| Value::None)
        }),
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
        // (signerToken, walletGeneration, accountId, network, roundId) -> bytes: the 64-byte
        // secret, then the 43-byte address (#347). On the owner thread, where the signer lives;
        // bytes, never hex text, so the host can clear them.
        "voting_hotkey_derive" => a.check(5).and_then(|()| {
            let (secret, address) =
                session::derive_hotkey(a.u32(0)?, a.u32(1)?, a.str(2)?, a.str(3)?, a.str(4)?)?;
            let mut out = Vec::with_capacity(secret.len() + address.len());
            out.extend_from_slice(&secret);
            out.extend_from_slice(&address);
            Ok(Value::Bytes(out))
        }),
        // (database, network, source, staticConfig, dynamicConfig, roundId, roundResponse, hotkeySecret, contextJson)
        // Starts the driver on its own thread and returns at once; the host then polls
        // `voting_advance_result` with the context's channel (#296).
        "voting_advance" => a.check(9).and_then(|()| advance(a)),
        // The same arguments (the hotkey unused): one pass of share tracking (#295), started
        // the same way, its pass report taken with `voting_advance_result`.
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
    /// The engine performs the run's requests itself instead of queueing them for the
    /// host (#346); native targets only.
    #[serde(default)]
    native_http: bool,
    /// Requests the engine performs at once with `nativeHttp` (#294): 1 to 256, default 16.
    #[serde(default)]
    max_concurrent_requests: Option<usize>,
}

/// Requests a run with `nativeHttp` performs at once unless the host says otherwise,
/// as advance() does on the host (#294).
const CONCURRENT_REQUESTS: usize = 16;

/// The run's network: queued for the host, or performed by the engine itself (#346).
enum Route {
    Host(route::HostRoute<route::Queue>),
    #[cfg(not(target_family = "wasm"))]
    Native(crate::http::NativeRoute),
}

impl RouteHttp for Route {
    fn execute<'a>(
        &'a self,
        request: RouteRequest<'a>,
        on_dispatch: &'a (dyn Fn() + Send + Sync),
    ) -> RouteFuture<'a> {
        match self {
            Route::Host(route) => route.execute(request, on_dispatch),
            #[cfg(not(target_family = "wasm"))]
            Route::Native(route) => route.execute(request, on_dispatch),
        }
    }

    fn enforces_connect_timeout(&self) -> bool {
        match self {
            Route::Host(route) => route.enforces_connect_timeout(),
            #[cfg(not(target_family = "wasm"))]
            Route::Native(route) => route.enforces_connect_timeout(),
        }
    }
}

/// Cancels a run's own requests (the engine's HTTP, #346); the host's are cancelled
/// through their channel.
type Canceller = Arc<dyn Fn() + Send + Sync>;

/// The route `context` asks for on `channel`, and what cancels its requests.
fn route_for(context: &Context) -> Result<(Arc<Route>, Option<Canceller>), String> {
    if !context.native_http {
        if context.max_concurrent_requests.is_some() {
            return Err("INVALID_ARGUMENT".into());
        }
        let queue = route::Queue::new(context.channel.clone());
        return Ok((Arc::new(Route::Host(route::HostRoute::new(queue))), None));
    }
    #[cfg(not(target_family = "wasm"))]
    {
        let limit = match context.max_concurrent_requests {
            None => CONCURRENT_REQUESTS,
            Some(n @ 1..=crate::http::MAX_CONCURRENCY) => n,
            Some(_) => return Err("INVALID_ARGUMENT".into()),
        };
        let net = crate::http::Net::new(limit);
        let cancel = Arc::clone(&net);
        Ok((
            Arc::new(Route::Native(crate::http::NativeRoute::new(net))),
            Some(Arc::new(move || cancel.cancel())),
        ))
    }
    #[cfg(target_family = "wasm")]
    {
        let _ = CONCURRENT_REQUESTS;
        Err("RUNTIME_UNAVAILABLE".into())
    }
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

/// Round drivers started on this process's owner threads, by request channel: each
/// keeps what stops it (#297) and, once it has ended, its outcome until the host takes
/// it with `voting_advance_result`.
struct Drive {
    owner: std::thread::ThreadId,
    /// The session that started it (#350), whose close cancels it.
    session: u64,
    database: u32,
    stop: Arc<Stop>,
    /// Cancels the requests the engine performs itself, if it does (#346).
    net: Option<Canceller>,
    state: State,
}

enum State {
    Running,
    /// Cancelled, and the host detached (#366): its outcome is ABORTED, while the
    /// driver finishes the proof in progress, persists it, and ends. The entry goes
    /// when the driver ends.
    Detached,
    Ended(Outcome),
}

impl Drive {
    fn running(&self) -> bool {
        matches!(self.state, State::Running)
    }

    /// Cancels the driver and detaches from it (#297, #366): its requests fail at once,
    /// and it stops as soon as no proof of its would be lost. Call with DRIVES held,
    /// then [`wake::notify`] the channel once it is released.
    fn cancel(&mut self, channel: &str) {
        self.stop.request();
        if let Some(net) = &self.net {
            net();
        }
        route::cancel(channel);
        self.state = State::Detached;
    }
}

static DRIVES: Mutex<BTreeMap<String, Drive>> = Mutex::new(BTreeMap::new());
/// Signalled whenever a driver ends.
static ENDED: Condvar = Condvar::new();
/// The longest closing a wallet waits for its voting drivers to stop, well inside the
/// 30 s a reopen waits for a destroyed runtime (`storage::DRAIN_WAIT`), so the wallet
/// reopens after a reload even when a driver is mid-proof (#350).
pub const STOP_WAIT: Duration = Duration::from_secs(10);
/// Running drivers plus outcomes not yet taken.
const MAX_DRIVES: usize = 64;
/// The driver's stack: proving orchestration and SQLite need more than the default.
const DRIVER_STACK: usize = 16 * 1024 * 1024;

fn drives() -> MutexGuard<'static, BTreeMap<String, Drive>> {
    DRIVES.lock().unwrap_or_else(|p| p.into_inner())
}

/// A channel's run from its reservation until it ends. Dropped before its driver
/// starts, it frees the channel; dropped by the driver thread, it records the
/// outcome (a panic's, if the driver unwound). Either way the channel closes, so
/// whatever the run leaves unanswered is dropped, never performed later.
struct Run {
    channel: String,
    started: bool,
    outcome: Option<Outcome>,
}

impl Drop for Run {
    fn drop(&mut self) {
        let mut drives = drives();
        // Under DRIVES, so a concurrent `voting_cancel` cannot reopen the channel.
        route::close(&self.channel);
        let detached = drives
            .get(&self.channel)
            .is_some_and(|drive| matches!(drive.state, State::Detached));
        if self.started && !detached {
            let outcome = self
                .outcome
                .take()
                .unwrap_or_else(|| Err("RUNTIME_PANIC".into()));
            if let Some(drive) = drives.get_mut(&self.channel) {
                drive.state = State::Ended(outcome);
            }
        } else {
            // Nobody takes a detached run's outcome or events.
            drives.remove(&self.channel);
            if detached {
                progress::forget(&self.channel);
            }
        }
        drop(drives);
        ENDED.notify_all();
        // A host waiting on the run takes its outcome now (#346).
        wake::notify(&self.channel);
    }
}

/// Cancels the drivers started on this owner thread over `handles` and detaches from
/// them; with a `deadline`, waits until then for every one of them (detached ones
/// included) to end. Those still running after it stay detached (#350).
fn stop_drives(handles: &[u32], deadline: Option<Instant>) {
    let owner = std::thread::current().id();
    let ours = |drive: &Drive| drive.owner == owner && handles.contains(&drive.database);
    let mut drives = drives();
    let mut cancelled = Vec::new();
    for (channel, drive) in drives.iter_mut() {
        if ours(drive) && drive.running() {
            drive.cancel(channel);
            cancelled.push(channel.clone());
        }
    }
    drop(drives);
    for channel in &cancelled {
        wake::notify(channel);
    }
    if let Some(deadline) = deadline {
        let mut drives = self::drives();
        while drives
            .values()
            .any(|drive| ours(drive) && !matches!(drive.state, State::Ended(_)))
        {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            drives = ENDED
                .wait_timeout(drives, left)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
    }
}

/// Cancels the drivers `session` started and forgets their outcomes (#350): after a
/// reload no JavaScript is left to take them. Running ones are detached and end on
/// their own, once no proof of theirs would be lost.
pub fn release_session(session: u64) {
    let mut drives = drives();
    let mut ended = Vec::new();
    let mut cancelled = Vec::new();
    for (channel, drive) in drives.iter_mut().filter(|(_, d)| d.session == session) {
        match drive.state {
            State::Ended(_) => ended.push(channel.clone()),
            State::Running => {
                drive.cancel(channel);
                cancelled.push(channel.clone());
            }
            State::Detached => {}
        }
    }
    for channel in &ended {
        drives.remove(channel);
        progress::forget(channel);
    }
    drop(drives);
    for channel in cancelled.iter().chain(&ended) {
        wake::notify(channel);
    }
}

/// Waits until no driver this host detached from is still running on `database`
/// (#366): such a driver is finishing a proof and persisting it, and the run about to
/// start resumes from that proof instead of proving it again.
fn after_detached(database: u32, own: &str) {
    let mut drives = drives();
    while drives.iter().any(|(channel, drive)| {
        channel != own && drive.database == database && matches!(drive.state, State::Detached)
    }) {
        drives = ENDED.wait(drives).unwrap_or_else(|p| p.into_inner());
    }
}

/// Reserves `channel` for a run on `database`: INVALID_ARGUMENT while another run holds
/// it (or its outcome is not yet taken). The run frees the channel if it drops unstarted.
fn reserve(
    channel: &str,
    database: u32,
    stop: Arc<Stop>,
    net: Option<Canceller>,
) -> Result<Run, String> {
    let mut drives = drives();
    // Under DRIVES, so `release_session` finds every drive it allowed.
    let session = crate::session::current();
    if !crate::session::is_open(session) {
        return Err("CLOSED".into());
    }
    if drives.contains_key(channel) {
        return Err("INVALID_ARGUMENT".into());
    }
    if drives.len() >= MAX_DRIVES {
        return Err("RESOURCE_LIMIT".into());
    }
    drives.insert(
        channel.to_string(),
        Drive {
            owner: std::thread::current().id(),
            session,
            database,
            stop,
            net,
            state: State::Running,
        },
    );
    Ok(Run {
        channel: channel.to_string(),
        started: false,
        outcome: None,
    })
}

/// Runs `work` on a thread of its own as `run`'s driver over `database`, once no
/// detached driver is still finishing a proof there, and returns once it has started.
/// A spawn that fails drops `run` unstarted with the closure, freeing the channel.
fn start(run: Run, database: u32, work: impl FnOnce() -> Outcome + Send + 'static) -> Outcome {
    std::thread::Builder::new()
        .name("zakura-voting-driver".into())
        .stack_size(DRIVER_STACK)
        .spawn(move || {
            let mut run = run;
            run.started = true;
            after_detached(database, &run.channel);
            run.outcome = Some(work());
        })
        .map(|_| Value::None)
        .map_err(|_| "RUNTIME_UNAVAILABLE".into())
}

/// Starts the round driver on a thread of its own over the polled host route, and
/// returns once it has started: the owner thread stays free for the wallet's other
/// calls while the driver proves (#296). JavaScript serves the driver's requests
/// through `voting_host_next` / `voting_host_reply`, takes its JSON report with
/// `voting_advance_result`, and stops it with `voting_cancel`.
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
    let database = a.u32(0)?;
    let stop = Stop::new(ChainSubmissionControl::new(1));
    let (route, net) = route_for(&context)?;
    let run = reserve(&channel, database, Arc::clone(&stop), net)?;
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
    let events: Box<dyn RoundDriveReporter + Send> = if context.progress {
        Box::new(progress::Reporter::new(context.channel.clone()))
    } else {
        Box::new(NoopRoundDriveReporter {})
    };
    // The stop watches the run's proofs, so a cancel never discards one (#366).
    let events = stop.reporter(events);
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
    let voting_db = session::database(database)?;
    let binding = round::binding(&trusted, network, hotkey);
    start(run, database, move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .map_err(|e| e.to_string())?;
        let report = runtime.block_on(drive::advance_round(
            voting_db,
            network,
            servers,
            route,
            HelperHealth::default(),
            binding,
            host,
            RoundDrivePolicy::default(),
            stop.control(),
            events.as_ref(),
        ))?;
        let view = RoundRunReportView::try_from(report).map_err(|e| format!("{e:?}"))?;
        serde_json::to_string(&view)
            .map(Value::Str)
            .map_err(|e| e.to_string())
    })
}

/// Starts one pass of share tracking for the round (#295) on a thread of its own,
/// serving its helper requests through the host like [`advance`]. Its outcome, taken
/// with `voting_advance_result`, is `zcash_voting`'s pass report as JSON
/// (`next_delay_seconds`: when to run the next pass, absent when nothing is pending).
fn track_shares(a: &Args) -> Outcome {
    let (source, static_bytes, dynamic_bytes) = (a.str(2)?, a.bytes(3)?, a.bytes(4)?);
    let trusted =
        round::trusted_round(source, static_bytes, dynamic_bytes, a.str(5)?, a.bytes(6)?)?;
    let context: Context = serde_json::from_str(a.str(8)?).map_err(|_| "INVALID_ARGUMENT")?;
    if context.channel.is_empty() || context.channel.len() > 64 {
        return Err("INVALID_ARGUMENT".into());
    }
    let database = a.u32(0)?;
    let endpoints = chain_endpoints(source, static_bytes, dynamic_bytes)?;
    let voting_db = session::database(database)?;
    // Cancelling the run (`voting_cancel`) cancels its requests and, through the
    // control, stops the pass between helpers and shares (#371).
    let (route, net) = route_for(&context)?;
    let stop = Stop::new(ChainSubmissionControl::new(1));
    let run = reserve(&context.channel, database, Arc::clone(&stop), net)?;
    let now = context.now_seconds.unwrap_or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    });
    let round_id = trusted.params.vote_round_id.clone();
    let vote_end = (trusted.vote_end_time > 0).then_some(trusted.vote_end_time);
    start(run, database, move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .map_err(|e| e.to_string())?;
        let cancelled = move || stop.stopped();
        let report = runtime.block_on(drive::track_shares(
            voting_db, route, endpoints, &round_id, now, vote_end, &cancelled,
        ))?;
        serde_json::to_string(&ShareTrackingPassReportView::from(report))
            .map(Value::Str)
            .map_err(|e| e.to_string())
    })
}

/// The outcome of the driver on `channel`: none while it runs; then, once, its JSON
/// report or its error. ABORTED from the moment it is cancelled (#366), even while it
/// still finishes a proof. STALE_HANDLE for a channel with no driver.
fn advance_result(channel: &str) -> Outcome {
    let mut drives = drives();
    match drives.get(channel).map(|drive| &drive.state) {
        None => Err("STALE_HANDLE".into()),
        Some(State::Running) => Ok(Value::None),
        Some(State::Detached) => Err("ABORTED".into()),
        Some(State::Ended(_)) => match drives.remove(channel).map(|drive| drive.state) {
            Some(State::Ended(outcome)) => outcome,
            _ => Err("STALE_HANDLE".into()),
        },
    }
}

/// Cancels the driver on `channel` and detaches from it (#297, #366): its pending and
/// later requests fail at once, its outcome is ABORTED at once, and it stops at its
/// next checkpoint. A proof already running is not interrupted (zcash_voting cannot
/// stop the prover): the driver finishes it on its worker, persists it, then stops, and
/// the next run on the database waits for that and resumes from the proof. Whether a
/// running driver was found.
fn cancel(channel: &str) -> bool {
    let mut drives = drives();
    let found = match drives.get_mut(channel) {
        Some(drive) if drive.running() => {
            drive.cancel(channel);
            true
        }
        _ => false,
    };
    drop(drives);
    if found {
        wake::notify(channel);
    }
    found
}

/// Whether a host waiting on `channel` has something to do: the driver has ended (or
/// there is none), it reported progress, or, when `requests`, it queued a request.
fn ready(channel: &str, requests: bool) -> bool {
    let ended = drives().get(channel).is_none_or(|drive| !drive.running());
    ended || progress::has_events(channel) || (requests && route::has_requests(channel))
}

/// Whether the driver on `channel` has ended, one the host detached from included: its
/// proof in progress is saved (#426).
fn finished(channel: &str) -> bool {
    drives()
        .get(channel)
        .is_none_or(|drive| matches!(drive.state, State::Ended(_)))
}

/// The names [`deferred`] takes: the blocking `zb_call` refuses them (#428).
pub const DEFERRED: &[&str] = &["voting_fetch", "voting_wait"];

/// Calls that finish later, from another thread, so the calling (JavaScript) thread
/// never blocks or polls (#346):
///
/// - `voting_wait(channel, flags)` resolves (with none) once the driver on `channel` has
///   something for the host: it ended (or there is no such driver), it reported
///   progress, or, with flag 1, it queued a request for the host. At once if it already
///   has. The host then takes what there is, and waits again. With flag 2 it resolves only
///   once the driver has ended, one the host detached from included (#426): its proof in
///   progress is saved, so the wallet can close without losing it.
/// - `voting_fetch(id, url, timeoutMs)` GETs `url` over the engine's own HTTP client and
///   resolves with the body of a 2xx response, or fails with `TRANSPORT_ERROR` naming the
///   URL; a redirect is refused, never followed, and no cookie is sent (#371).
///   `voting_fetch_cancel(id)` stops it.
///
/// Returns `finish` back for other names.
pub fn deferred<F: FnOnce(Vec<u8>) + Send + 'static>(
    name: &str,
    args: &Args,
    finish: F,
) -> Result<(), F> {
    if name == "voting_fetch" {
        fetch(args, finish);
        return Ok(());
    }
    if name != "voting_wait" {
        return Err(finish);
    }
    let parsed = args
        .check(2)
        .and_then(|()| Ok((args.str(0)?.to_owned(), args.u32(1)?)));
    match parsed {
        Ok((channel, flags)) if flags <= 2 => {
            let checked = channel.clone();
            wake::wait(
                &channel,
                move || match flags {
                    2 => finished(&checked),
                    _ => ready(&checked, flags == 1),
                },
                Box::new(move || finish(crate::wire::ok(Value::None))),
            );
        }
        Ok(_) => finish(crate::wire::error("INVALID_ARGUMENT")),
        Err(code) => finish(crate::wire::error(code)),
    }
    Ok(())
}

/// `voting_fetch(id, url, timeoutMs)`: see [`deferred`].
fn fetch<F: FnOnce(Vec<u8>) + Send + 'static>(args: &Args, finish: F) {
    let parsed = args.check(3).and_then(|()| {
        Ok((
            args.str(0)?.to_owned(),
            args.str(1)?.to_owned(),
            args.u32(2)?,
        ))
    });
    let (id, url, timeout_ms) = match parsed {
        Ok(parsed) => parsed,
        Err(code) => return finish(crate::wire::error(code)),
    };
    #[cfg(not(target_family = "wasm"))]
    crate::http::start_get(
        &id,
        url,
        std::time::Duration::from_millis(timeout_ms.into()),
        move |outcome| {
            finish(match outcome {
                Ok(body) => crate::wire::ok(Value::Bytes(body)),
                Err(error) => crate::wire::error(error),
            })
        },
    );
    #[cfg(target_family = "wasm")]
    {
        let _ = (id, url, timeout_ms);
        finish(crate::wire::error("RUNTIME_UNAVAILABLE"));
    }
}

/// A request for the host, as `voting_host_next` returns it (#346): a u32 LE length, the
/// request's JSON metadata `{id, method, url, headers, timeoutMs, maxResponseBytes}`,
/// then the body's bytes. The body never passes through JSON or text.
fn host_request(id: u64, request: route::HostRequest) -> Value {
    let meta = serde_json::json!({
        "id": id, "method": request.method, "url": request.url, "headers": request.headers,
        "timeoutMs": request.timeout_ms, "maxResponseBytes": request.max_response_bytes,
    })
    .to_string();
    let mut out = Vec::with_capacity(4 + meta.len() + request.body.len());
    out.extend_from_slice(&(meta.len() as u32).to_le_bytes());
    out.extend_from_slice(meta.as_bytes());
    out.extend_from_slice(&request.body);
    Value::Bytes(out)
}

/// The host's answer to a request (`voting_host_reply`): `meta` is `{status, headers}` with
/// the body's bytes in `body`, or `{failure: "before"|"after"|"read", message}` and no body.
fn host_reply(channel: &str, id: &str, meta: &str, body: Option<&[u8]>) -> Outcome {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Reply {
        status: Option<u16>,
        #[serde(default)]
        headers: Vec<(String, String)>,
        failure: Option<String>,
        #[serde(default)]
        message: String,
    }
    let id: u64 = id.parse().map_err(|_| "INVALID_ARGUMENT")?;
    let reply: Reply = serde_json::from_str(meta).map_err(|_| "INVALID_ARGUMENT")?;
    let outcome = match (reply.failure.as_deref(), reply.status, body) {
        (None, Some(status), body) => Ok(RouteResponse {
            status,
            headers: reply.headers,
            body: body.unwrap_or_default().to_vec(),
        }),
        (Some("before"), None, None) => Err(route::HostFailure::BeforeDispatch(reply.message)),
        (Some("after"), None, None) => Err(route::HostFailure::AfterDispatch(reply.message)),
        (Some("read"), None, None) => Err(route::HostFailure::ResponseRead(reply.message)),
        _ => return Err("INVALID_ARGUMENT".into()),
    };
    Ok(Value::Bool(route::reply(channel, id, outcome)))
}

/// Calls JavaScript makes on its own thread while the driver runs.
pub fn stateless(name: &str, a: &Args) -> Option<Outcome> {
    let r = match name {
        // Pure functions of their inputs: callable on runtime 0 and on owners.
        // Pure functions of their inputs: callable on runtime 0 and on owners.
        "voting_config_static" => a
            .check(2)
            .and_then(|()| text(config::resolve_static(a.str(0)?, a.bytes(1)?))),
        "voting_config_resolve" => a.check(4).and_then(|()| {
            text(config::resolve_dynamic(
                a.str(0)?,
                a.bytes(1)?,
                a.bytes(2)?,
                utf8(a.opt_bytes(3)?)?,
            ))
        }),
        "voting_round_trusted" => a.check(5).and_then(|()| {
            text(round::trusted_round_json(
                a.str(0)?,
                a.bytes(1)?,
                a.bytes(2)?,
                a.str(3)?,
                a.bytes(4)?,
            ))
        }),
        // (source, staticConfig, dynamicConfig, roundList or overview, nowSeconds)
        //   -> JSON [{roundId, round}] (#298, #348)
        "voting_open_rounds" => a.check(5).and_then(|()| {
            text(round::open_rounds_json(
                a.str(0)?,
                a.bytes(1)?,
                a.bytes(2)?,
                a.bytes(3)?,
                a.u32(4)?.into(),
            ))
        }),
        // Round building (#95). (treeState) -> JSON {height, snapshotBlockhash, ncRoot}
        "voting_round_anchor" => a.check(1).and_then(|()| {
            text(zcashjs_bindings_voting::builder::anchor_from_tree_state(
                a.bytes(0)?,
            ))
        }),
        // (encodedProposals) -> hex SHA-256
        "voting_round_proposals_hash" => a.check(1).and_then(|()| {
            Ok(Value::Str(
                zcashjs_bindings_voting::builder::proposals_hash(a.str(0)?),
            ))
        }),
        // (roundIdHex, eaPk, layoutJson, keyId, secret) -> JSON {entry, publicKey}
        "voting_round_attest" => a.check(5).and_then(|()| {
            text(zcashjs_bindings_voting::builder::attest_round(
                a.str(0)?,
                a.bytes(1)?,
                a.str(2)?,
                a.str(3)?,
                a.bytes(4)?,
            ))
        }),
        // (network) -> bytes: the 64-byte secret, then the 43-byte address (#348). Bytes,
        // never hex in JSON, so the host can clear every copy it holds; the secret's copies
        // here are wiped (`zeroize`), in one allocation of the result's exact size.
        "voting_hotkey_generate" => a.check(1).and_then(|()| {
            let (secret, address) = session::generate_hotkey(a.str(0)?)?;
            let mut out = Vec::with_capacity(secret.len() + address.len());
            out.extend_from_slice(&secret);
            out.extend_from_slice(&address);
            Ok(Value::Bytes(out))
        }),
        // (channel) -> JSON {events: [RoundDriveEventView], dropped, ended} or none (#295)
        "voting_progress_next" => a
            .check(1)
            .and_then(|()| Ok(progress::take(a.str(0)?).map_or(Value::None, Value::Str))),
        // (channel) -> bytes: [u32 LE n][n bytes of JSON metadata][body] (see host_request), or none
        "voting_host_next" => a.check(1).and_then(|()| {
            Ok(match route::next_request(a.str(0)?) {
                Some((id, request)) => host_request(id, request),
                None => Value::None,
            })
        }),
        // (channel) -> none while the driver runs; then, once, its JSON report or its error (#296)
        "voting_advance_result" => a.check(1).and_then(|()| advance_result(a.str(0)?)),
        // (channel) -> whether a running driver was cancelled (#297)
        "voting_cancel" => a.check(1).and_then(|()| Ok(Value::Bool(cancel(a.str(0)?)))),
        // (id) -> whether a voting_fetch was in flight to cancel (#371)
        #[cfg(not(target_family = "wasm"))]
        "voting_fetch_cancel" => a
            .check(1)
            .and_then(|()| Ok(Value::Bool(crate::http::cancel_get(a.str(0)?)))),
        // (channel, id, replyJson, body): see host_reply
        "voting_host_reply" => a
            .check(4)
            .and_then(|()| host_reply(a.str(0)?, a.str(1)?, a.str(2)?, a.opt_bytes(3)?)),
        _ => return None,
    };
    Some(r)
}

#[cfg(test)]
mod tests;
