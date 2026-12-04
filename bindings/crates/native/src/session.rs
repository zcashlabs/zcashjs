//! Sessions (#350): what one JavaScript runtime started, released when it goes away.
//!
//! React Native installs the transport once per JS runtime, and a bundle reload (or
//! `Updates.reloadAsync`) replaces the runtime without ending the process. Runtimes are
//! destroyed with their install, but runtime 0's state is process-global: gRPC calls,
//! native objects (viewing keys, PCZTs) and voting drivers. Each records the session
//! that started it, and `close` releases them all, as JavaScript never will after a
//! reload: it cancels the session's gRPC calls, frees its objects, cancels its voting
//! drivers and drops their outcomes. Anything the session starts after `close` is
//! refused with CLOSED.
//!
//! Session 0 is no session (the FFI host tests and embedders that call `zb_call_start`):
//! it is never closed, and its state lives until JavaScript releases it, as before.
use std::cell::Cell;
use std::collections::HashSet;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

static OPEN: Mutex<Option<HashSet<u64>>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);
const MAX_SESSIONS: usize = 1024;

thread_local! {
    /// The session of the call running on this thread.
    static CURRENT: Cell<u64> = const { Cell::new(0) };
}

/// A new session, or None when too many are open.
pub fn open() -> Option<u64> {
    let mut open = OPEN.lock().unwrap_or_else(|p| p.into_inner());
    let open = open.get_or_insert_with(HashSet::new);
    if open.len() >= MAX_SESSIONS {
        return None;
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    open.insert(id);
    Some(id)
}

/// Whether `session` may still start calls and keep state. Session 0 always may.
pub fn is_open(session: u64) -> bool {
    session == 0
        || OPEN
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .is_some_and(|open| open.contains(&session))
}

/// The session of the call running on this thread (0 outside one).
pub fn current() -> u64 {
    CURRENT.with(Cell::get)
}

/// Runs `f` as a call of `session`: what it creates belongs to the session.
pub fn enter<R>(session: u64, f: impl FnOnce() -> R) -> R {
    struct Restore(u64);
    impl Drop for Restore {
        fn drop(&mut self) {
            CURRENT.with(|c| c.set(self.0));
        }
    }
    let _restore = Restore(CURRENT.with(|c| c.replace(session)));
    f()
}

/// Closes `session` and releases what it left: its runtimes (as `runtime::destroy`),
/// gRPC calls, native objects and voting drivers. Idempotent; 0 is ignored.
pub fn close(session: u64) {
    if session == 0 {
        return;
    }
    // Refuse new state first: each table checks the session under its own lock, so
    // whatever was added before this point is found by the sweeps below.
    if let Some(open) = OPEN.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
        open.remove(&session);
    }
    crate::runtime::destroy_session(session);
    #[cfg(all(feature = "grpc", not(target_family = "wasm")))]
    crate::grpc::release_session(session);
    crate::dispatch::release_session(session);
    #[cfg(feature = "voting")]
    crate::voting::release_session(session);
}
