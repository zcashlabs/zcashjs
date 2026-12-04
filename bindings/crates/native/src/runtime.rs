//! Runtimes and calls.
//!
//! A runtime is one owner thread. The core keeps wallet and signer state in
//! thread-locals, so each runtime has its own domain, exactly like one WASM instance
//! per worker. A Rust panic poisons only that runtime (later calls fail with
//! DOMAIN_INVALID), matching a trapped WASM instance.
//!
//! Every call returns a ticket. `wait` blocks until its result; `poll` does not.
//! A call started with a completion (`start_with`) has no ticket to wait on: its
//! completion runs exactly once with the result, on the thread that finishes it.
//! Runtime 0 runs stateless functions on the calling thread, except network calls
//! (the gRPC thread), file and proving-parameter calls ([`OFF_THREAD`], one shared
//! worker thread) and `voting_wait` (finished by whatever ends the wait, #346), so the
//! caller (the JavaScript thread on React Native) never waits on the network or on disk
//! (#281). The rest stay on the calling thread (#350): the binding API they serve is
//! synchronous, as it is in the WebAssembly build, so the caller would wait for them on
//! any thread. Most are short; PCZT parsing, combining and redacting, `viewing_open` and
//! `lightwire_decode` grow with their (bounded) inputs, and `grpc_open` only validates
//! and queues its call for the gRPC thread.
use crate::wire::{self, Args, Value};
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Condvar, Mutex};
#[cfg(unix)]
use std::time::{Duration, Instant};

/// Receives the result of a call started with `start_with` (#284).
pub type Completion = Box<dyn FnOnce(Vec<u8>) + Send>;

pub struct Ticket {
    result: Mutex<Option<Vec<u8>>>,
    ready: Condvar,
    /// A completion call: `finish` hands the result to it instead of storing it.
    done: Mutex<Option<Completion>>,
}
impl Ticket {
    fn new(done: Option<Completion>) -> Arc<Self> {
        Arc::new(Self {
            result: Mutex::new(None),
            ready: Condvar::new(),
            done: Mutex::new(done),
        })
    }
    fn finish(&self, bytes: Vec<u8>) {
        let done = self.done.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(done) = done {
            COMPLETIONS.fetch_sub(1, Ordering::AcqRel);
            done(bytes);
            return;
        }
        *self.result.lock().unwrap_or_else(|p| p.into_inner()) = Some(bytes);
        self.ready.notify_all();
    }
}
impl Drop for Ticket {
    // A completion call whose work was dropped unfinished still completes, once.
    fn drop(&mut self) {
        if self.done.get_mut().is_ok_and(|done| done.is_some()) {
            self.finish(wire::fatal("RUNTIME_PANIC"));
        }
    }
}

struct Job {
    name: String,
    args: Args,
    ticket: Arc<Ticket>,
}

struct Runtime {
    jobs: Mutex<Option<Sender<Job>>>,
    /// Set by `destroy`: the owner fails the calls still queued with CLOSED instead of
    /// running them, so a destroyed runtime closes its wallets after its current call (#376).
    closed: Arc<AtomicBool>,
    /// The session that created it (#350), whose close destroys it.
    session: u64,
}

static RUNTIMES: Mutex<Option<HashMap<u64, Arc<Runtime>>>> = Mutex::new(None);
static TICKETS: Mutex<Option<HashMap<u64, Arc<Ticket>>>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);
/// Completion calls not finished yet; they count against MAX_TICKETS with the tickets.
static COMPLETIONS: AtomicUsize = AtomicUsize::new(0);
/// Destroyed runtimes whose owner thread is still finishing its queued calls (#279).
static DRAINING: Mutex<usize> = Mutex::new(0);
static DRAINED: Condvar = Condvar::new();
const MAX_RUNTIMES: usize = 64;
const MAX_TICKETS: usize = 4096;
/// The ticket of a call refused because the ticket table is full: it never ran, and
/// waiting or polling it reports a non-fatal RESOURCE_LIMIT the caller may retry (#125).
pub const FULL: u64 = u64::MAX;
/// Scanning, proving and SQLite recursion need more than the default 2 MiB stack.
const OWNER_STACK: usize = 16 * 1024 * 1024;

// Panic text can contain wallet data; report a fixed code only.
fn panic_message(_payload: &(dyn std::any::Any + Send)) -> String {
    "RUNTIME_PANIC".into()
}

/// What the panic hook prints: where the panic happened, never its message (#376).
pub(crate) fn panic_report(location: Option<&std::panic::Location<'_>>) -> String {
    let at = location.map_or_else(String::new, |l| format!(" at {}:{}", l.file(), l.line()));
    format!("zcashjs native: panicked{at}; the message is withheld (it can hold wallet data)")
}

/// Replace the default panic hook, which prints the panic's message (and so possibly
/// keys, addresses or amounts) to standard error, with one that reports only where it
/// happened: to standard error, and to the system log where an app's standard error goes
/// nowhere (logcat on Android, os_log on Apple platforms, #428). The call still fails with
/// RUNTIME_PANIC. Installed once, by the first runtime or call; the hook is process-wide
/// (#376). A hook installed before it (another library's, or a crash reporter's) still
/// runs after the report, with the panic as Rust gives it: it is the app's (#428). Rust's
/// default hook is not chained, since it prints the message. A developer debugging the
/// core (or a failing test) can keep Rust's default hook with
/// `ZCASHJS_NATIVE_PANIC_MESSAGES=1`.
fn quiet_panics() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        if std::env::var_os("ZCASHJS_NATIVE_PANIC_MESSAGES").is_some_and(|v| v == "1") {
            return;
        }
        let previous = app_hook();
        std::panic::set_hook(Box::new(move |info| {
            let report = panic_report(info.location());
            {
                use std::io::Write;
                // Not `eprintln!`, which panics (aborting, inside a panic) if stderr is closed.
                let _ = writeln!(std::io::stderr(), "{report}");
            }
            system_log(&report);
            if let Some(previous) = &previous {
                previous(info);
            }
        }));
    });
}

type PanicHook = Box<dyn Fn(&std::panic::PanicHookInfo<'_>) + Sync + Send + 'static>;

/// The panic hook installed before ours, unless it is Rust's default one. `take_hook`
/// returns the default hook when none was set, and leaves the default installed: a second
/// `take_hook` returns it, which identifies it (the same function and vtable in std).
fn app_hook() -> Option<PanicHook> {
    let current = std::panic::take_hook();
    let default = std::panic::take_hook();
    let is_default = std::ptr::eq(
        &*current as *const (dyn Fn(&std::panic::PanicHookInfo<'_>) + Sync + Send),
        &*default as *const (dyn Fn(&std::panic::PanicHookInfo<'_>) + Sync + Send),
    );
    (!is_default).then_some(current)
}

/// Writes `report` (which holds no panic message) to the platform log an app team reads.
#[cfg(target_os = "android")]
fn system_log(report: &str) {
    #[link(name = "log")]
    unsafe extern "C" {
        fn __android_log_write(priority: i32, tag: *const u8, text: *const u8) -> i32;
    }
    const ANDROID_LOG_ERROR: i32 = 6;
    let Ok(text) = std::ffi::CString::new(report) else {
        return;
    };
    unsafe {
        __android_log_write(
            ANDROID_LOG_ERROR,
            c"zcashjs".as_ptr().cast(),
            text.as_ptr().cast(),
        )
    };
}

/// Writes `report` (which holds no panic message) to the platform log an app team reads:
/// `os_log_error(OS_LOG_DEFAULT, "%{public}s", report)`, which is a C macro over
/// `_os_log_impl` and an encoded argument buffer.
#[cfg(target_vendor = "apple")]
fn system_log(report: &str) {
    use std::ffi::c_void;
    unsafe extern "C" {
        static __dso_handle: u8;
        static _os_log_default: u8;
        fn _os_log_impl(
            dso: *const c_void,
            log: *const c_void,
            kind: u8,
            format: *const u8,
            buffer: *const u8,
            size: u32,
        );
    }
    const OS_LOG_TYPE_ERROR: u8 = 0x10;
    // The format must live in the image: the log stores its offset, not its text. Where
    // clang puts os_log formats.
    #[unsafe(link_section = "__TEXT,__oslogstring,cstring_literals")]
    static FORMAT: [u8; 11] = *b"%{public}s\0";
    let Ok(text) = std::ffi::CString::new(report) else {
        return;
    };
    // Summary (has non-scalar arguments), argument count, then the one argument:
    // descriptor (string, public), size, and the pointer's bytes.
    let pointer = (text.as_ptr() as usize).to_ne_bytes();
    let mut buffer = [0u8; 4 + size_of::<usize>()];
    buffer[..4].copy_from_slice(&[0x02, 1, 0x22, size_of::<usize>() as u8]);
    buffer[4..].copy_from_slice(&pointer);
    unsafe {
        _os_log_impl(
            (&raw const __dso_handle).cast(),
            (&raw const _os_log_default).cast(),
            OS_LOG_TYPE_ERROR,
            FORMAT.as_ptr().cast(),
            buffer.as_ptr(),
            buffer.len() as u32,
        );
    }
}

#[cfg(not(any(target_os = "android", target_vendor = "apple")))]
fn system_log(_report: &str) {}

/// Runtime-0 calls that finish on another thread, never on the caller's: network
/// calls on the gRPC thread, voting fetches and waits, and [`OFF_THREAD`] calls on the
/// file worker. The blocking `zb_call` refuses them rather than block its caller (the
/// JavaScript thread) on them (#376).
pub fn deferred(name: &str) -> bool {
    #[cfg(all(feature = "grpc", not(target_family = "wasm")))]
    if crate::grpc::DEFERRED.contains(&name) {
        return true;
    }
    // `voting_fetch` finishes on the HTTP thread, `voting_wait` when the run has news (#428).
    #[cfg(feature = "voting")]
    if crate::voting::DEFERRED.contains(&name) {
        return true;
    }
    OFF_THREAD.contains(&name)
}

/// Stateless calls that read or write files: `proving_load` reads and hashes about
/// 50 MB, `file_sha256` a whole parameter file, and `proving_unload` frees what the
/// loads hold. `start` runs them in order on one worker thread, shared by every caller,
/// instead of on the calling thread.
const OFF_THREAD: &[&str] = &[
    "proving_load",
    "file_sha256",
    "file_append",
    "file_size",
    "file_remove",
    "file_commit",
    // Frees about 51 MB of parameters, in order with the loads queued before it (#350).
    "proving_unload",
];
struct FileJob {
    session: u64,
    name: String,
    args: Args,
    finish: Box<dyn FnOnce(Vec<u8>) + Send>,
}
static FILES: Mutex<Option<Sender<FileJob>>> = Mutex::new(None);

/// Queue `job` on the file worker, starting it on first use. Returns the job if
/// the worker is unavailable, for the caller to run it in place.
fn offload(job: FileJob) -> Result<(), FileJob> {
    let mut files = FILES.lock().unwrap_or_else(|p| p.into_inner());
    if files.is_none() {
        let (tx, rx) = channel::<FileJob>();
        let spawned = std::thread::Builder::new()
            .name("zakura-files".into())
            .spawn(move || {
                for FileJob {
                    session,
                    name,
                    args,
                    finish,
                } in rx
                {
                    let result = crate::session::enter(session, || run_stateless(&name, &args));
                    drop(args);
                    finish(result);
                }
            });
        if spawned.is_err() {
            return Err(job);
        }
        *files = Some(tx);
    }
    let Some(tx) = files.as_ref() else {
        return Err(job);
    };
    match tx.send(job) {
        Ok(()) => Ok(()),
        // The worker is gone: forget it (the next call starts another) and run in place.
        Err(std::sync::mpsc::SendError(job)) => {
            *files = None;
            Err(job)
        }
    }
}

/// Finishes its ticket once: with a result, or with RUNTIME_PANIC when dropped unfinished
/// (a panic in the gRPC task holding it), so a waiter never blocks forever (#285).
struct Finish(Option<Arc<Ticket>>);
impl Finish {
    fn call(mut self, bytes: Vec<u8>) {
        if let Some(ticket) = self.0.take() {
            ticket.finish(bytes);
        }
    }
}
impl Drop for Finish {
    fn drop(&mut self) {
        if let Some(ticket) = self.0.take() {
            ticket.finish(wire::fatal("RUNTIME_PANIC"));
        }
    }
}

/// Run a stateless function on the calling thread.
pub fn run_stateless(name: &str, args: &Args) -> Vec<u8> {
    // A panic must fail this call, never unwind into the C caller (#285).
    #[cfg(all(feature = "grpc", not(target_family = "wasm")))]
    match catch_unwind(AssertUnwindSafe(|| crate::grpc::stateless(name, args))) {
        Ok(Some(result)) => return result,
        Ok(None) => {}
        Err(payload) => return wire::fatal(panic_message(&*payload)),
    }
    // A panic here is RUNTIME_PANIC, as in the gRPC branch, never a fall-through to
    // METHOD_NOT_SUPPORTED (#350).
    #[cfg(feature = "voting")]
    match catch_unwind(AssertUnwindSafe(|| crate::voting::stateless(name, args))) {
        Ok(Some(Ok(value))) => return wire::ok(value),
        Ok(Some(Err(code))) => return wire::error(code),
        Ok(None) => {}
        Err(payload) => return wire::fatal(panic_message(&*payload)),
    }
    match catch_unwind(AssertUnwindSafe(|| crate::dispatch::stateless(name, args))) {
        Ok(Some(Ok(Ok(value)))) => wire::ok(value),
        Ok(Some(Ok(Err(code)))) => wire::error(code),
        Ok(Some(Err(crate::dispatch::ErrorObject(message)))) => {
            wire::encode_result(wire::ERROR_OBJECT, &Value::Str(message))
        }
        Ok(None) => wire::fatal("METHOD_NOT_SUPPORTED"),
        Err(payload) => wire::fatal(panic_message(&*payload)),
    }
}

pub fn create() -> Result<u64, &'static str> {
    create_in(0)
}

/// Create a runtime for `session` (#350): its calls belong to the session, and closing
/// the session destroys it.
pub fn create_in(session: u64) -> Result<u64, &'static str> {
    quiet_panics();
    let mut runtimes = RUNTIMES.lock().map_err(|_| "DOMAIN_INVALID")?;
    if !crate::session::is_open(session) {
        return Err("CLOSED");
    }
    let runtimes = runtimes.get_or_insert_with(HashMap::new);
    if runtimes.len() >= MAX_RUNTIMES {
        return Err("RESOURCE_LIMIT");
    }
    let (tx, rx) = channel::<Job>();
    let flag = Arc::new(AtomicBool::new(false));
    let closed = Arc::new(AtomicBool::new(false));
    let destroyed = closed.clone();
    std::thread::Builder::new()
        .name("zakura-wallet-owner".into())
        .stack_size(OWNER_STACK)
        .spawn(move || {
            crate::session::enter(session, || {
                for Job {
                    name,
                    mut args,
                    ticket,
                } in rx
                {
                    if destroyed.load(Ordering::Acquire) {
                        drop(args);
                        ticket.finish(wire::fatal("CLOSED"));
                        continue;
                    }
                    if flag.load(Ordering::Acquire) {
                        ticket.finish(wire::fatal("DOMAIN_INVALID"));
                        continue;
                    }
                    let outcome = catch_unwind(AssertUnwindSafe(|| owned(&name, &mut args)));
                    drop(args);
                    ticket.finish(match outcome {
                        Ok(bytes) => bytes,
                        Err(payload) => {
                            flag.store(true, Ordering::Release);
                            wire::fatal(panic_message(&*payload))
                        }
                    });
                }
                // Channel closed (destroyed): close the wallets now, releasing their
                // directories before anyone waiting in `await_drained` retries them.
                #[cfg(feature = "wallet")]
                let _ = catch_unwind(crate::storage::close_all);
                let mut draining = DRAINING.lock().unwrap_or_else(|p| p.into_inner());
                *draining -= 1;
                DRAINED.notify_all();
            })
        })
        .map_err(|_| "RUNTIME_UNAVAILABLE")?;
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    runtimes.insert(
        id,
        Arc::new(Runtime {
            jobs: Mutex::new(Some(tx)),
            closed,
            session,
        }),
    );
    Ok(id)
}

fn owned(name: &str, args: &mut Args) -> Vec<u8> {
    #[cfg(feature = "wallet")]
    if let Some(outcome) = crate::dispatch::owned(name, args) {
        return match outcome {
            Ok(value) => wire::ok(value),
            Err(code) => wire::error(code),
        };
    }
    #[cfg(feature = "voting")]
    if let Some(outcome) = crate::voting::call(name, args) {
        return match outcome {
            Ok(value) => wire::ok(value),
            Err(code) => wire::error(code),
        };
    }
    // Stateless functions are also callable on an owner (e.g. from a worker-shaped host).
    run_stateless(name, args)
}

/// Stop accepting calls. The call the owner thread is running finishes; calls still
/// queued fail with CLOSED without running. Then the owner closes its wallets and exits.
pub fn destroy(id: u64) {
    let runtime = RUNTIMES
        .lock()
        .ok()
        .and_then(|mut r| r.as_mut().and_then(|r| r.remove(&id)));
    if let Some(runtime) = runtime {
        *DRAINING.lock().unwrap_or_else(|p| p.into_inner()) += 1;
        runtime.closed.store(true, Ordering::Release);
        runtime
            .jobs
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
    }
}

/// Destroy every runtime `session` created (#350).
pub fn destroy_session(session: u64) {
    let ids: Vec<u64> = RUNTIMES
        .lock()
        .ok()
        .and_then(|r| {
            r.as_ref().map(|r| {
                r.iter()
                    .filter(|(_, rt)| rt.session == session)
                    .map(|(id, _)| *id)
                    .collect()
            })
        })
        .unwrap_or_default();
    ids.into_iter().for_each(destroy);
}

/// Waits up to `timeout` for destroyed runtimes to finish closing their wallets.
/// False at once if none is closing, so a directory busy for another reason is not
/// waited on (a JS reload destroys the old runtimes just before reopening, #279).
/// Unix only: its one caller is the directory lock, which WASI does not take.
#[cfg(unix)]
pub fn await_drained(timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut draining = DRAINING.lock().unwrap_or_else(|p| p.into_inner());
    if *draining == 0 {
        return false;
    }
    while *draining > 0 {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        draining = DRAINED
            .wait_timeout(draining, left)
            .unwrap_or_else(|p| p.into_inner())
            .0;
    }
    true
}

/// Start a call. Runtime 0 runs stateless functions immediately on this thread,
/// except network calls and [`OFF_THREAD`] file calls, which finish on their own threads.
pub fn start(runtime: u64, name: String, args: Args) -> u64 {
    start_with(runtime, name, args, None)
}

/// Start a call, as `start`. With `done`, the call has no ticket (0 is returned) and
/// `done` runs exactly once with the result: on the thread that finishes the call,
/// which may be this one before `start_with` returns.
pub fn start_with(runtime: u64, name: String, args: Args, done: Option<Completion>) -> u64 {
    start_in(0, runtime, name, args, done)
}

/// Start a call of `session` (#350), as `start_with`. A closed session's call fails
/// with CLOSED. Runtime 0's calls run as the session's, so the state they leave (gRPC
/// calls, objects, voting drivers) is released when it closes; a runtime's calls are
/// its creating session's.
pub fn start_in(
    session: u64,
    runtime: u64,
    name: String,
    args: Args,
    done: Option<Completion>,
) -> u64 {
    quiet_panics();
    // Admission comes first, so a refused call never runs with its result dropped.
    let tickets = TICKETS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map_or(0, HashMap::len);
    if tickets + COMPLETIONS.load(Ordering::Acquire) >= MAX_TICKETS {
        return match done {
            Some(done) => {
                done(wire::error("RESOURCE_LIMIT"));
                0
            }
            None => FULL,
        };
    }
    let completion = done.is_some();
    if completion {
        COMPLETIONS.fetch_add(1, Ordering::AcqRel);
    }
    let ticket = Ticket::new(done);
    if !crate::session::is_open(session) {
        ticket.finish(wire::fatal("CLOSED"));
    } else if runtime == 0 {
        crate::session::enter(session, || {
            // Network calls finish their ticket from the gRPC thread; the caller never blocks.
            // A panic there (or here) drops `finish`, which then fails the ticket (#285).
            let finish = Finish(Some(ticket.clone()));
            #[cfg(all(feature = "grpc", not(target_family = "wasm")))]
            let finish = match catch_unwind(AssertUnwindSafe(|| {
                crate::grpc::deferred(&name, &args, move |bytes| finish.call(bytes))
            })) {
                Ok(Err(finish)) => Some(finish),
                Ok(Ok(())) | Err(_) => None,
            };
            #[cfg(not(all(feature = "grpc", not(target_family = "wasm"))))]
            let finish = Some(move |bytes: Vec<u8>| finish.call(bytes));
            // A wait on a voting run finishes when the run has something for the host (#346).
            #[cfg(feature = "voting")]
            let finish = finish.and_then(|finish| {
                match catch_unwind(AssertUnwindSafe(|| {
                    crate::voting::deferred(&name, &args, finish)
                })) {
                    Ok(Err(finish)) => Some(finish),
                    Ok(Ok(())) | Err(_) => None,
                }
            });
            if let Some(finish) = finish {
                let job = FileJob {
                    session,
                    name,
                    args,
                    finish: Box::new(finish),
                };
                let local = if OFF_THREAD.contains(&job.name.as_str()) {
                    offload(job).err()
                } else {
                    Some(job)
                };
                // A job the worker never ran drops its `Finish`, which fails the ticket.
                if let Some(FileJob {
                    name, args, finish, ..
                }) = local
                {
                    finish(run_stateless(&name, &args));
                }
            }
        });
    } else {
        let target = RUNTIMES
            .lock()
            .ok()
            .and_then(|r| r.as_ref().and_then(|r| r.get(&runtime).cloned()));
        let sent = target.and_then(|rt| {
            let jobs = rt.jobs.lock().unwrap_or_else(|p| p.into_inner());
            jobs.as_ref().map(|tx| {
                tx.send(Job {
                    name,
                    args,
                    ticket: ticket.clone(),
                })
                .is_ok()
            })
        });
        if sent != Some(true) {
            ticket.finish(wire::fatal("CLOSED"));
        }
    }
    if completion {
        return 0;
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let mut tickets = TICKETS.lock().unwrap_or_else(|p| p.into_inner());
    // Admitted above; concurrent starts may overshoot the bound slightly, never drop a result.
    tickets.get_or_insert_with(HashMap::new).insert(id, ticket);
    id
}

fn ticket(id: u64) -> Option<Arc<Ticket>> {
    TICKETS
        .lock()
        .ok()
        .and_then(|t| t.as_ref().and_then(|t| t.get(&id).cloned()))
}
fn retire(id: u64) {
    if let Ok(mut t) = TICKETS.lock() {
        t.as_mut().map(|t| t.remove(&id));
    }
}

pub fn wait(id: u64) -> Vec<u8> {
    if id == FULL {
        return wire::error("RESOURCE_LIMIT");
    }
    let Some(ticket) = ticket(id) else {
        return wire::fatal("RESOURCE_LIMIT");
    };
    let mut result = ticket.result.lock().unwrap_or_else(|p| p.into_inner());
    while result.is_none() {
        result = ticket.ready.wait(result).unwrap_or_else(|p| p.into_inner());
    }
    let bytes = result.take().unwrap();
    drop(result);
    retire(id);
    bytes
}

pub fn poll(id: u64) -> Vec<u8> {
    if id == FULL {
        return wire::error("RESOURCE_LIMIT");
    }
    let Some(ticket) = ticket(id) else {
        return wire::fatal("RESOURCE_LIMIT");
    };
    let taken = ticket
        .result
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take();
    match taken {
        Some(bytes) => {
            retire(id);
            bytes
        }
        None => vec![wire::PENDING],
    }
}

#[cfg(all(test, feature = "grpc", not(target_family = "wasm")))]
mod tests {
    use super::*;

    fn stateless(name: &str) -> Vec<u8> {
        wait(start(0, name.into(), Args(Vec::new())))
    }

    /// A panic in a stateless gRPC entry, in `deferred` or in its gRPC task fails that
    /// call with RUNTIME_PANIC; nothing unwinds into the caller or leaves it waiting (#285).
    #[test]
    fn a_panicking_call_fails_and_the_runtime_stays_usable() {
        for name in ["__test_panic", "__test_panic_now", "__test_panic_task"] {
            assert_eq!(stateless(name), wire::fatal("RUNTIME_PANIC"), "{name}");
        }
        assert_eq!(stateless("identity")[0], wire::OK);
        // The gRPC thread outlived its task's panic: a later task runs and completes.
        assert_eq!(stateless("__test_panic_task"), wire::fatal("RUNTIME_PANIC"));
        // Calls that do not panic still finish exactly once, with their own result.
        let next = Args(vec![Value::U32(u32::MAX)]);
        assert_eq!(
            wait(start(0, "grpc_next".into(), next)),
            wire::error("CLOSED")
        );
    }
}
