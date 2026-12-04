//! Cancelling a run while it proves (#366), with real ZKP1 and ZKP2 proofs from the
//! hermetic fixtures (crates/voting/tests/support/proving.rs).
//!
//! The round driver's own path to these proofs needs a live stack (a wallet at a
//! snapshot, a PIR fleet, a vote chain), so the runs here are the engine's own
//! (reserve, start, cancel, voting_close's stop, advance_result) around a driver of the
//! same shape as zcash_voting's: it reports `ProofStarting`, proves on a worker, checks
//! the control right before persisting (and discards the proof if cancelled, as
//! zcash_voting does), persists, reports the proof's end, and checks the control again
//! before the next proof.
//!
//! Proving is expensive (K=11..13); run with `--release`.

use std::{
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};

use super::*;
use zcashjs_bindings_voting::zcash_voting::{
    BALLOT_DIVISOR,
    prelude::{DelegationProgress, RoundDriveEvent},
    session::NextStep,
    vote::VoteCommitStage,
    vote_work::RoundStepProgress,
};

// Formatted as part of the voting crate (edition 2021), not this one.
#[rustfmt::skip]
#[path = "../../../voting/tests/support/proving.rs"]
mod proving;

/// What the runs persisted, and how many proofs of each kind they started.
#[derive(Default)]
struct Store {
    zkp1: Option<(Vec<u8>, voting_circuits::delegation::Instance)>,
    zkp2: Option<(Vec<u8>, voting_circuits::vote_proof::Instance)>,
    zkp1_started: usize,
    zkp2_started: usize,
}

/// One run of the driver over `store`: proves whatever is not persisted yet, telling
/// `proving` when each proof starts.
fn driver(
    stop: Arc<Stop>,
    store: Arc<Mutex<Store>>,
    voter: Arc<proving::Voter>,
    bundle: Arc<Mutex<Option<voting_circuits::delegation::DelegationBundle>>>,
    proving: mpsc::Sender<&'static str>,
) -> impl FnOnce() -> Outcome + Send + 'static {
    move || {
        let events = stop.reporter(Box::new(NoopRoundDriveReporter {}));
        let control = stop.control().clone();
        let delegate = NextStep::Delegate { bundle_index: 0 };
        let cast = NextStep::CastVote {
            bundle_index: 0,
            proposal_id: 1,
            choice: 1,
        };
        let progress = |step: &NextStep, progress| {
            events.report(RoundDriveEvent::StepProgress {
                step: step.clone(),
                progress,
            })
        };
        let delegation = |progress| RoundStepProgress::Delegation {
            bundle_index: 0,
            progress,
        };
        let mut proved = Vec::new();

        let persisted = store.lock().unwrap().zkp1.clone();
        let (_, instance) = match persisted {
            Some(zkp1) => zkp1,
            None => {
                progress(&delegate, delegation(DelegationProgress::ProofStarting));
                store.lock().unwrap().zkp1_started += 1;
                let _ = proving.send("zkp1");
                let circuit = bundle.lock().unwrap().take().expect("one ZKP1 is proved");
                let zkp1 = proving::prove_delegation(circuit);
                if control.is_cancelled() {
                    return Err("ZKP1 discarded".into());
                }
                store.lock().unwrap().zkp1 = Some(zkp1.clone());
                progress(&delegate, delegation(DelegationProgress::ProofComplete));
                proved.push("zkp1");
                zkp1
            }
        };
        if control.is_cancelled() {
            return Ok(Value::Str(format!("cancelled after {proved:?}")));
        }
        if store.lock().unwrap().zkp2.is_none() {
            progress(
                &cast,
                RoundStepProgress::VoteCommit(VoteCommitStage::ProofStarting {
                    proposal_id: 1,
                    bundle_index: 0,
                }),
            );
            store.lock().unwrap().zkp2_started += 1;
            let _ = proving.send("zkp2");
            let (tree, position) = proving::vote_tree(instance.van_comm);
            let (vote, _) = proving::prove_vote(&voter, &tree, position);
            if control.is_cancelled() {
                return Err("ZKP2 discarded".into());
            }
            store.lock().unwrap().zkp2 = Some((vote.proof, vote.instance));
            progress(
                &cast,
                RoundStepProgress::DelegateAndVoteBatchPersisted { bundle_index: 0 },
            );
            proved.push("zkp2");
        }
        Ok(Value::Str(format!("proved {proved:?}")))
    }
}

/// Polls `channel`'s outcome until the driver ends.
fn outcome(channel: &str) -> Outcome {
    loop {
        match advance_result(channel) {
            Ok(Value::None) => std::thread::sleep(Duration::from_millis(20)),
            other => return other,
        }
    }
}

/// Whether the engine still has a driver on `channel` (one it detached from included).
fn registered(channel: &str) -> bool {
    drives().contains_key(channel)
}

#[test]
fn cancelling_during_a_real_proof_rejects_at_once_and_the_next_run_resumes_from_it() {
    const DATABASE: u32 = 0x366;
    let (voter, bundle) = proving::delegation(3 * BALLOT_DIVISOR + 1_000);
    let (voter, bundle) = (Arc::new(voter), Arc::new(Mutex::new(Some(bundle))));
    let store = Arc::new(Mutex::new(Store::default()));
    let (proving, started) = mpsc::channel();
    let run = |channel: &str| {
        let stop = Stop::new(ChainSubmissionControl::new(1));
        let reserved = reserve(channel, DATABASE, Arc::clone(&stop), None).expect("reserve");
        let work = driver(
            stop,
            Arc::clone(&store),
            Arc::clone(&voter),
            Arc::clone(&bundle),
            proving.clone(),
        );
        start(reserved, DATABASE, work).expect("start");
    };
    // Cancel the moment a proof reports that it started: even the fastest proof takes
    // far longer than the engine needs to answer.
    let into_proof = || {
        started
            .recv_timeout(Duration::from_secs(120))
            .expect("a proof starts")
    };

    // 1. voting_cancel during ZKP1: ABORTED at once, while the proof still runs.
    run("cancel-366-a");
    assert_eq!(into_proof(), "zkp1");
    let asked = Instant::now();
    assert!(cancel("cancel-366-a"));
    assert_eq!(advance_result("cancel-366-a"), Err("ABORTED".into()));
    let rejected = asked.elapsed();
    eprintln!("ZKP1: advance rejected {rejected:?} after the cancel");
    assert!(rejected < Duration::from_millis(250), "{rejected:?}");
    let (kept, running) = (
        store.lock().unwrap().zkp1.is_some(),
        registered("cancel-366-a"),
    );
    assert!(
        !kept && running,
        "the proof was still running when advance rejected (persisted {kept}, registered {running})"
    );

    // 2. The next run waits for that proof, reuses it, and proves ZKP2; voting_close's
    //    stop during ZKP2 detaches at once as well.
    run("cancel-366-b");
    assert_eq!(
        into_proof(),
        "zkp2",
        "the next run started with ZKP2: ZKP1 was kept"
    );
    assert!(!registered("cancel-366-a"), "the cancelled run has ended");
    {
        let store = store.lock().unwrap();
        let (zkp1, instance) = store.zkp1.as_ref().expect("ZKP1 was persisted");
        voting_circuits::delegation::verify_delegation_proof(zkp1, instance)
            .expect("the kept ZKP1 verifies");
        assert_eq!(
            (store.zkp1_started, store.zkp2_started),
            (1, 1),
            "the cancelled run stopped before ZKP2, and ZKP1 was proved once"
        );
    }
    let asked = Instant::now();
    stop_drives(&[DATABASE], None);
    assert_eq!(advance_result("cancel-366-b"), Err("ABORTED".into()));
    let rejected = asked.elapsed();
    eprintln!("ZKP2: close detached {rejected:?} after it was asked");
    assert!(rejected < Duration::from_millis(250), "{rejected:?}");
    assert!(
        store.lock().unwrap().zkp2.is_none() && registered("cancel-366-b"),
        "the proof was still running when close returned"
    );

    // 3. The run after that proves nothing: both proofs were kept.
    run("cancel-366-c");
    assert_eq!(outcome("cancel-366-c"), Ok(Value::Str("proved []".into())));
    assert!(!registered("cancel-366-b"));
    let store = store.lock().unwrap();
    assert_eq!((store.zkp1_started, store.zkp2_started), (1, 1));
    let (zkp2, instance) = store.zkp2.as_ref().expect("ZKP2 was persisted");
    voting_circuits::vote_proof::verify_vote_proof(zkp2, instance).expect("the kept ZKP2 verifies");
    assert!(started.try_recv().is_err(), "no proof started after ZKP2");
}

/// A driver on `channel` over `database` that runs until the sender drops, as one
/// mid-proof runs until its proof ends whatever cancels it.
fn stuck(channel: &str, database: u32) -> (mpsc::Sender<()>, Arc<Stop>) {
    let (tx, rx) = mpsc::channel::<()>();
    let stop = Stop::new(ChainSubmissionControl::new(1));
    let run = reserve(channel, database, Arc::clone(&stop), None).unwrap();
    start(run, database, move || {
        let _ = rx.recv();
        Ok(Value::None)
    })
    .unwrap();
    (tx, stop)
}

fn until(condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !condition() {
        assert!(Instant::now() < deadline, "condition not reached");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn ended(channel: &str) -> bool {
    drives()
        .get(channel)
        .is_some_and(|d| matches!(d.state, State::Ended(_)))
}

fn detached(channel: &str) -> bool {
    drives()
        .get(channel)
        .is_some_and(|d| matches!(d.state, State::Detached))
}

/// Closing a wallet waits for its drivers only until its deadline (#350): one that is
/// still running then (mid-proof, say) stays detached, and the wallet closes anyway.
#[test]
fn a_stuck_driver_is_left_detached_once_the_wait_is_over() {
    let (release, stop) = stuck("test-stuck", 9001);
    let asked = Instant::now();
    stop_drives(&[9001], Some(Instant::now() + Duration::from_millis(100)));
    let waited = asked.elapsed();
    assert!(
        waited >= Duration::from_millis(100) && waited < Duration::from_secs(5),
        "{waited:?}"
    );
    assert!(stop.stopped());
    assert!(detached("test-stuck"));
    assert_eq!(advance_result("test-stuck"), Err("ABORTED".into()));
    // When it ends, its outcome is dropped and the channel is free again.
    drop(release);
    until(|| !registered("test-stuck"));
    assert_eq!(advance_result("test-stuck"), Err("STALE_HANDLE".into()));
    let (release, _) = stuck("test-stuck", 9001);
    drop(release);
    until(|| ended("test-stuck"));
    assert_eq!(advance_result("test-stuck"), Ok(Value::None));
}

/// `name(channel)` through the native call path, as React Native makes it.
fn native(name: &str, channel: &str) -> Outcome {
    let mut args = Vec::new();
    crate::wire::encode_value(&mut args, &Value::Str(channel.into()));
    let bytes = crate::call(0, name, &args);
    let mut decoded = crate::wire::decode_args(&bytes[1..]).expect("result encoding");
    match (bytes[0], decoded.remove(0)) {
        (0, value) => Ok(value),
        (_, Value::Str(code)) => Err(code),
        (_, other) => Err(format!("{other:?}")),
    }
}

/// #297, #366: `voting_cancel` finds a running driver, whose outcome is ABORTED at once
/// and stays so while it still runs; once it ends its channel is gone, and cancelling
/// it again finds nothing. The driver is held until the test releases it, so the cancel
/// always lands while it runs (a real driver with nothing to do can end first).
#[test]
fn voting_cancel_rejects_a_running_driver_at_once_and_forgets_it_once_it_ends() {
    let (release, stop) = stuck("test-cancel", 9004);
    assert_eq!(
        native("voting_advance_result", "test-cancel"),
        Ok(Value::None)
    );
    assert_eq!(
        native("voting_cancel", "test-cancel"),
        Ok(Value::Bool(true))
    );
    assert!(stop.stopped());
    assert_eq!(
        native("voting_advance_result", "test-cancel"),
        Err("ABORTED".into())
    );
    assert_eq!(
        native("voting_cancel", "test-cancel"),
        Ok(Value::Bool(false)),
        "a detached driver is not cancelled twice"
    );
    assert_eq!(
        native("voting_advance_result", "test-cancel"),
        Err("ABORTED".into())
    );
    drop(release);
    until(|| !registered("test-cancel"));
    assert_eq!(
        native("voting_advance_result", "test-cancel"),
        Err("STALE_HANDLE".into())
    );
    assert_eq!(
        native("voting_cancel", "test-cancel"),
        Ok(Value::Bool(false))
    );
}

#[test]
fn a_wallet_close_waits_for_a_driver_that_stops_in_time() {
    let (release, _) = stuck("test-prompt", 9002);
    let stopper = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        drop(release);
    });
    stop_drives(&[9002], Some(Instant::now() + Duration::from_secs(5)));
    // It returned because the driver ended, not because the deadline passed.
    assert!(!registered("test-prompt"));
    stopper.join().unwrap();
}

#[test]
fn closing_a_session_cancels_its_drivers_and_drops_their_outcomes() {
    let session = crate::session::open().unwrap();
    let (release, stop) = crate::session::enter(session, || {
        let (done, _) = stuck("test-session-ended", 9003);
        drop(done);
        stuck("test-session-running", 9003)
    });
    let (theirs, _) = stuck("test-session-other", 9003);
    until(|| ended("test-session-ended"));
    crate::session::close(session);
    assert!(!registered("test-session-ended"));
    assert!(stop.stopped());
    assert!(detached("test-session-running"));
    assert!(drives()["test-session-other"].running());
    drop(release);
    until(|| !registered("test-session-running"));
    // A closed session starts no driver.
    let refused = crate::session::enter(session, || {
        reserve(
            "test-session-late",
            9003,
            Stop::new(ChainSubmissionControl::new(1)),
            None,
        )
        .err()
    });
    assert_eq!(refused, Some("CLOSED".into()));
    drop(theirs);
    until(|| ended("test-session-other"));
    assert_eq!(advance_result("test-session-other"), Ok(Value::None));
}

/// #426: `voting_wait` with flag 2 resolves only once a driver the host detached from has
/// ended (its proof saved), where flag 0 resolves at once for it; that is what lets the
/// host wait for the proof before it closes the wallet.
#[test]
fn waiting_with_flag_2_lasts_until_a_detached_driver_ends() {
    let (release, _) = stuck("test-saved", 9005);
    assert!(cancel("test-saved"));
    let wait = |flags: u32| {
        let (tx, rx) = mpsc::channel();
        let args = Args(vec![Value::Str("test-saved".into()), Value::U32(flags)]);
        assert!(deferred("voting_wait", &args, move |bytes| tx.send(bytes).unwrap()).is_ok());
        rx
    };
    let at_once = wait(0);
    assert_eq!(
        at_once.recv_timeout(Duration::from_secs(5)).unwrap(),
        crate::wire::ok(Value::None),
        "flag 0: a detached driver is not running"
    );
    let saved = wait(2);
    assert!(
        saved.recv_timeout(Duration::from_millis(200)).is_err(),
        "flag 2 waits while the detached driver still runs"
    );
    drop(release);
    assert_eq!(
        saved.recv_timeout(Duration::from_secs(5)).unwrap(),
        crate::wire::ok(Value::None)
    );
    assert!(!registered("test-saved"));
    // With no driver on the channel, it resolves at once; a flag past 2 is refused.
    assert_eq!(
        wait(2).recv_timeout(Duration::from_secs(5)).unwrap(),
        crate::wire::ok(Value::None)
    );
    assert_eq!(
        wait(3).recv_timeout(Duration::from_secs(5)).unwrap(),
        crate::wire::error("INVALID_ARGUMENT")
    );
}

/// #426: the prepare entry that took the hotkey secret as hex in JSON is gone.
#[test]
fn voting_prepare_delegation_is_not_an_engine_entry() {
    let args = Args(vec![Value::U32(1), Value::U32(1), Value::Str("{}".into())]);
    assert!(call("voting_prepare_delegation", &args).is_none());
}
