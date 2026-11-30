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
        ChainSubmissionClientConfig, ChainSubmissionControl, HelperClient, HelperHealth, NoopRoundDriveReporter,
        RoundBinding, RoundDrivePolicy, RoundDriver, RoundExecutor, RoundHostContext, RoundHostSourceBridge,
        RoundRunReport, VotingDb,
    },
    HelperTransport, HyperTransport, Network, RouteHttp,
};

/// Runs `binding`'s round on `voting_db` until only the host can make progress.
/// `host` is asked for fresh context (time, helpers, delegation inputs) on each
/// dispatch. Steps that fail during the run are isolated in the report, not
/// returned as errors; an error here means the run could not start.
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
) -> Result<RoundRunReport, String> {
    let transport = Arc::new(HyperTransport::with_shared_route(route));
    let helper_transport: Arc<dyn HelperTransport> = transport.clone();
    let executor = RoundExecutor::with_transport(
        voting_db,
        Arc::clone(&transport),
        ChainSubmissionClientConfig::for_network(network, chain_endpoints),
        HelperClient::new(helper_transport, helper_health),
    )
    .map_err(|failure| format!("build round executor: {}", failure.message()))?
    .with_binding(binding)
    .map_err(|error| format!("bind round executor: {error}"))?
    .with_tree_transport(transport);
    Ok(RoundDriver::new(&executor)
        .with_policy(policy)
        .run(&RoundHostSourceBridge::new(host), control, &NoopRoundDriveReporter {})
        .await)
}
