//! Stopping a round driver without throwing away the proof it is computing (#366).
//!
//! `zcash_voting` checks its [`ChainSubmissionControl`] between heavy jobs and
//! again right before it persists a finished proof, never inside the halo2
//! prover. Cancelling the control while a proof runs therefore saves no time
//! (the proof still runs to the end on its worker) and loses the proof: the
//! check before persisting discards it, and the next run proves it again.
//!
//! A [`Stop`] defers the cancellation instead. It watches the run's events: a
//! bundle is proving from its `ProofStarting` (ZKP1 or ZKP2) until the event
//! that follows the proof's persistence (`ProofComplete` for a delegation,
//! any later step outcome for a vote). [`Stop::request`] cancels the control
//! at once when nothing is proving, and otherwise as soon as the last proof in
//! progress is durable, so the run stops at its next checkpoint with the proof
//! kept for the next run. The host does not wait for any of this: it detaches
//! from the run when it asks it to stop.
//!
//! A proof that starts after the request (a vote proof the same job begins
//! right after its delegation proof, before it sees the cancellation) is not
//! waited for: the run is cancelled at once and that proof is discarded.

use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex},
};

use zcash_voting::{
    prelude::{ChainSubmissionControl, DelegationProgress, RoundDriveEvent, RoundDriveReporter},
    session::NextStep,
    vote::VoteCommitStage,
    vote_work::RoundStepProgress,
};

#[derive(Default)]
struct State {
    requested: bool,
    /// Bundles with a proof in progress that is not yet durable.
    proving: BTreeSet<u32>,
}

/// A run's control, cancelled once nothing it is proving would be lost.
pub struct Stop {
    control: ChainSubmissionControl,
    state: Mutex<State>,
}

impl Stop {
    pub fn new(control: ChainSubmissionControl) -> Arc<Self> {
        Arc::new(Self {
            control,
            state: Mutex::default(),
        })
    }

    /// The control to run the driver with.
    pub fn control(&self) -> &ChainSubmissionControl {
        &self.control
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Asks the run to stop: now if no proof is in progress, else once the
    /// proofs in progress are durable.
    pub fn request(&self) {
        let mut state = self.state();
        state.requested = true;
        if state.proving.is_empty() {
            self.control.cancel();
        }
    }

    /// Whether a proof is in progress.
    pub fn proving(&self) -> bool {
        !self.state().proving.is_empty()
    }

    /// Whether the control has been cancelled.
    pub fn stopped(&self) -> bool {
        self.control.is_cancelled()
    }

    /// Records what `event` says about the run's proofs.
    pub fn observe(&self, event: &RoundDriveEvent) {
        let mut state = self.state();
        match event {
            RoundDriveEvent::StepProgress { step, progress } => match progress {
                RoundStepProgress::Delegation {
                    bundle_index,
                    progress: DelegationProgress::ProofStarting,
                } => {
                    state.proving.insert(*bundle_index);
                }
                // Reported once the delegation proof is persisted (or found persisted).
                RoundStepProgress::Delegation {
                    bundle_index,
                    progress: DelegationProgress::ProofComplete,
                } => {
                    state.proving.remove(bundle_index);
                }
                RoundStepProgress::VoteCommit(VoteCommitStage::ProofStarting {
                    bundle_index,
                    ..
                }) => {
                    state.proving.insert(*bundle_index);
                }
                // Still inside the proving job.
                RoundStepProgress::Delegation { .. }
                | RoundStepProgress::VoteCommit(_)
                | RoundStepProgress::Selected(_)
                | RoundStepProgress::TreeSynced { .. } => {}
                // Anything else follows the job that persisted the vote proofs.
                _ => {
                    if let Some(bundle) = bundle_of(step) {
                        state.proving.remove(&bundle);
                    }
                }
            },
            RoundDriveEvent::StepFinished { step, .. }
            | RoundDriveEvent::StepFailed { step, .. }
            | RoundDriveEvent::AwaitingRepoll { step, .. } => {
                if let Some(bundle) = bundle_of(step) {
                    state.proving.remove(&bundle);
                }
            }
            RoundDriveEvent::BundleSkipped { bundle_index, .. } => {
                state.proving.remove(bundle_index);
            }
            _ => {}
        }
        if state.requested && state.proving.is_empty() {
            self.control.cancel();
        }
    }

    /// A reporter that records each event here, then passes it to `inner`.
    pub fn reporter(
        self: &Arc<Self>,
        inner: Box<dyn RoundDriveReporter + Send>,
    ) -> Box<dyn RoundDriveReporter + Send> {
        Box::new(Watch {
            stop: Arc::clone(self),
            inner,
        })
    }
}

struct Watch {
    stop: Arc<Stop>,
    inner: Box<dyn RoundDriveReporter + Send>,
}

impl RoundDriveReporter for Watch {
    fn report(&self, event: RoundDriveEvent) {
        self.stop.observe(&event);
        self.inner.report(event);
    }
}

/// The bundle a step works on: every step names one (`NextStep` is
/// non-exhaustive, so read it from the step's serialized form).
fn bundle_of(step: &NextStep) -> Option<u32> {
    serde_json::to_value(step)
        .ok()?
        .get("bundle_index")?
        .as_u64()?
        .try_into()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delegation(bundle_index: u32, progress: DelegationProgress) -> RoundDriveEvent {
        RoundDriveEvent::StepProgress {
            step: NextStep::Delegate { bundle_index },
            progress: RoundStepProgress::Delegation {
                bundle_index,
                progress,
            },
        }
    }

    fn vote_proof(bundle_index: u32) -> RoundDriveEvent {
        RoundDriveEvent::StepProgress {
            step: NextStep::CastVote {
                bundle_index,
                proposal_id: 1,
                choice: 0,
            },
            progress: RoundStepProgress::VoteCommit(VoteCommitStage::ProofStarting {
                proposal_id: 1,
                bundle_index,
            }),
        }
    }

    #[test]
    fn a_request_with_nothing_proving_cancels_at_once() {
        let stop = Stop::new(ChainSubmissionControl::new(1));
        stop.observe(&delegation(0, DelegationProgress::SelectingNotes));
        stop.request();
        assert!(stop.stopped());
    }

    #[test]
    fn a_request_during_a_delegation_proof_waits_for_it_to_be_persisted() {
        let stop = Stop::new(ChainSubmissionControl::new(1));
        stop.observe(&delegation(0, DelegationProgress::ProofStarting));
        stop.observe(&delegation(0, DelegationProgress::ProofProgress(0.5)));
        stop.request();
        assert!(!stop.stopped() && stop.proving());
        stop.observe(&delegation(0, DelegationProgress::ProofComplete));
        assert!(stop.stopped() && !stop.proving());
    }

    #[test]
    fn a_vote_proof_ends_with_the_next_outcome_of_its_bundle_and_every_bundle_counts() {
        let stop = Stop::new(ChainSubmissionControl::new(1));
        stop.observe(&vote_proof(0));
        stop.observe(&vote_proof(1));
        stop.request();
        stop.observe(&RoundDriveEvent::StepProgress {
            step: NextStep::CastVote {
                bundle_index: 0,
                proposal_id: 1,
                choice: 0,
            },
            progress: RoundStepProgress::DelegateAndVoteBatchPersisted { bundle_index: 0 },
        });
        assert!(!stop.stopped(), "bundle 1 is still proving");
        stop.observe(&RoundDriveEvent::BundleSkipped {
            bundle_index: 1,
            after: NextStep::Delegate { bundle_index: 1 },
        });
        assert!(stop.stopped());
    }

    #[test]
    fn events_pass_through_to_the_inner_reporter() {
        struct Count(Arc<std::sync::atomic::AtomicUsize>);
        impl RoundDriveReporter for Count {
            fn report(&self, _event: RoundDriveEvent) {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let stop = Stop::new(ChainSubmissionControl::new(1));
        let reporter = stop.reporter(Box::new(Count(Arc::clone(&seen))));
        reporter.report(delegation(0, DelegationProgress::ProofStarting));
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(stop.proving());
    }
}
