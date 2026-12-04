//! Driving a round to quiescence with `zcash_voting`'s own driver.
//!
//! This is the host assembly `zcash_voting` documents (its wallet example's
//! `advance_round_until_idle`), over [`HostRoute`](crate::route::HostRoute):
//! one transport serves helpers, the vote chain and vote-tree sync, and the
//! driver re-plans from durable state, runs what the plan lists, isolates
//! failures per bundle and stops at the first state only the host can resolve
//! (an open ballot, a missing signature, a terminal submission, or nothing to
//! do), which it reports.

use std::sync::Arc;

use zcash_voting::{
    prelude::{
        track_pending_shares, ChainSubmissionClientConfig, ChainSubmissionControl, HelperClient,
        HelperHealth, RoundBinding, RoundDrivePolicy, RoundDriveReporter, RoundDriver,
        RoundExecutor, RoundHostContext, RoundHostSourceBridge, RoundRunReport, ShareTimingPolicy,
        ShareTrackingParams, ShareTrackingReport, VotingDb,
    },
    session::Decision,
    vote_work::BallotIntent,
    HelperTransport, HyperTransport, Network, RouteHttp,
};

type Executor<R> = RoundExecutor<Arc<HyperTransport<R>>>;

fn executor<R: RouteHttp>(
    voting_db: Arc<VotingDb>,
    network: Network,
    chain_endpoints: Vec<String>,
    route: Arc<R>,
    helper_health: HelperHealth,
    binding: RoundBinding,
) -> Result<Executor<R>, String> {
    let transport = Arc::new(HyperTransport::with_shared_route(route));
    let helper_transport: Arc<dyn HelperTransport> = transport.clone();
    Ok(RoundExecutor::with_transport(
        voting_db,
        Arc::clone(&transport),
        ChainSubmissionClientConfig::for_network(network, chain_endpoints),
        HelperClient::new(helper_transport, helper_health),
    )
    .map_err(|failure| format!("build round executor: {}", failure.message()))?
    .with_binding(binding)
    .map_err(|error| format!("bind round executor: {error}"))?
    .with_tree_transport(transport))
}

/// Runs `binding`'s round on `voting_db` until only the host can make progress.
/// `host` is asked for fresh context (time, helpers, delegation inputs) on each
/// dispatch. Steps that fail during the run are isolated in the report, not
/// returned as errors; an error here means the run could not start. `events`
/// observes the run as it goes (#295).
#[allow(clippy::too_many_arguments)]
pub async fn advance_round<R: RouteHttp>(
    voting_db: Arc<VotingDb>,
    network: Network,
    chain_endpoints: Vec<String>,
    route: Arc<R>,
    helper_health: HelperHealth,
    binding: RoundBinding,
    host: impl Fn() -> RoundHostContext + Send + Sync,
    policy: RoundDrivePolicy,
    control: &ChainSubmissionControl,
    events: &dyn RoundDriveReporter,
) -> Result<RoundRunReport, String> {
    let executor = executor(
        voting_db,
        network,
        chain_endpoints,
        route,
        helper_health,
        binding,
    )?;
    Ok(RoundDriver::new(&executor)
        .with_policy(policy)
        .run(&RoundHostSourceBridge::new(host), control, events)
        .await)
}

/// One pass over the round's unconfirmed helper shares (#295): polls the
/// helpers for each share's confirmation, resubmits what is overdue before
/// vote end, and records what it learned. The round driver leaves these
/// shares to the host's background timer (`background_share_work_only`);
/// the report's `next_delay_seconds` is when to run the next pass, `None`
/// when nothing is pending. `cancelled` is polled between helpers and shares:
/// once it returns true the pass stops early, its report `cancelled` (#371).
pub async fn track_shares<R: RouteHttp>(
    voting_db: Arc<VotingDb>,
    route: Arc<R>,
    helper_urls: Vec<String>,
    round_id: &str,
    now_seconds: u64,
    vote_end_time_seconds: Option<u64>,
    cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> Result<ShareTrackingReport, String> {
    let transport: Arc<dyn HelperTransport> = Arc::new(HyperTransport::with_shared_route(route));
    let client = HelperClient::new(transport, HelperHealth::default());
    let params = ShareTrackingParams {
        round_id,
        configured_server_urls: &helper_urls,
        now_seconds,
        vote_end_time_seconds,
        policy: ShareTimingPolicy::default(),
    };
    track_pending_shares(&voting_db, &params, &client, cancelled)
        .await
        .map_err(crate::session::coded)
}

/// One ballot decision from the host: a 0-based option index, or `null` to skip.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Choice {
    pub proposal_id: u32,
    pub option: Option<u32>,
}

/// Records the voter's ballot (`choices`, JSON `[{proposalId, option}]`) for
/// `binding`'s round. zcash_voting checks every decision against the roster
/// and writes the batch in one transaction, so a rejected ballot changes
/// nothing. Returns the refreshed plan as JSON.
pub fn set_ballot<R: RouteHttp>(
    voting_db: Arc<VotingDb>,
    network: Network,
    chain_endpoints: Vec<String>,
    route: Arc<R>,
    binding: RoundBinding,
    choices: &str,
) -> Result<String, String> {
    let choices: Vec<Choice> = serde_json::from_str(choices).map_err(|_| "INVALID_ARGUMENT")?;
    let intents: Vec<BallotIntent> = choices
        .iter()
        .map(|c| BallotIntent {
            proposal_id: c.proposal_id,
            decision: c.option.map_or(Decision::Skipped, Decision::Choice),
        })
        .collect();
    let executor = executor(
        voting_db,
        network,
        chain_endpoints,
        route,
        HelperHealth::default(),
        binding,
    )?;
    let plan = executor
        .set_ballot_intents(&intents)
        .map_err(crate::session::coded)?;
    Ok(format!("{plan:?}"))
}
