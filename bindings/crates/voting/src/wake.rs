//! Waking a host that waits on a run's channel instead of polling it (#346).
//!
//! A host serving a round driver needs to act when the driver queues a request
//! for it, reports progress, or ends. Instead of polling for those on a timer, it
//! registers a waiter ([`wait`]): the waiter runs at once when `ready` already
//! holds, and otherwise the next time anything happens on the channel
//! ([`notify`]). Every waiter on a channel runs at the next notification, ready or
//! not; the host then looks at the channel and waits again if there is nothing to
//! do. A channel's waiters are released at the latest when its run ends.
//!
//! Lock order: [`wait`] calls `ready` while holding this module's lock, so code
//! that calls [`notify`] must not hold a lock that `ready` takes.

use std::{collections::BTreeMap, sync::Mutex};

type Waiter = Box<dyn FnOnce() + Send>;

static WAITERS: Mutex<BTreeMap<String, Vec<Waiter>>> = Mutex::new(BTreeMap::new());

fn waiters() -> std::sync::MutexGuard<'static, BTreeMap<String, Vec<Waiter>>> {
    WAITERS.lock().unwrap_or_else(|p| p.into_inner())
}

/// Runs `waiter` once something happens on `channel`: at once if `ready()`, else
/// at the channel's next [`notify`].
pub fn wait(channel: &str, ready: impl FnOnce() -> bool, waiter: Waiter) {
    let mut waiters = waiters();
    if ready() {
        drop(waiters);
        waiter();
        return;
    }
    waiters.entry(channel.to_string()).or_default().push(waiter);
}

/// Something happened on `channel`: runs every waiter registered on it.
pub fn notify(channel: &str) {
    let woken = waiters().remove(channel).unwrap_or_default();
    for waiter in woken {
        waiter();
    }
}

/// Waiters registered on `channel`, for tests.
pub fn waiting(channel: &str) -> usize {
    waiters().get(channel).map_or(0, Vec::len)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[test]
    fn a_waiter_runs_at_once_when_ready_and_otherwise_at_the_next_notification() {
        let runs = Arc::new(AtomicUsize::new(0));
        let counted = || {
            let runs = Arc::clone(&runs);
            Box::new(move || {
                runs.fetch_add(1, Ordering::SeqCst);
            }) as Waiter
        };
        wait("wake-test", || true, counted());
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        wait("wake-test", || false, counted());
        wait("wake-test", || false, counted());
        assert_eq!((runs.load(Ordering::SeqCst), waiting("wake-test")), (1, 2));
        notify("wake-other");
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        notify("wake-test");
        assert_eq!((runs.load(Ordering::SeqCst), waiting("wake-test")), (3, 0));
        notify("wake-test");
        assert_eq!(runs.load(Ordering::SeqCst), 3);
    }
}
