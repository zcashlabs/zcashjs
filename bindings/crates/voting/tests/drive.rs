//! zcash_voting's round driver over HostRoute, from durable state.
use std::sync::{Arc, Mutex};

use zcash_voting::prelude::{ChainSubmissionControl, HelperHealth, RoundDrivePolicy, RoundHostContext, VotingDb};
use zcash_voting::{wire::RoundRunReportView, Network, RouteResponse};
use zcashjs_bindings_voting::{drive, round, route::{HostFailure, HostFetch, HostFuture, HostRequest, HostRoute}};

const STATIC: &[u8] = include_bytes!("fixtures/stage-static-voting-config.json");
const DYNAMIC: &[u8] = include_bytes!("fixtures/stage-dynamic-voting-config.json");
const ROUND: &[u8] = include_bytes!("fixtures/stage-round.json");
const SOURCE: &str = "https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f";
const ROUND_ID: &str = "feb05137d34830ee7af826965b187bab1ee427f1db7af99df9bfade66331a72d";

#[derive(Clone, Default)]
struct Unreachable(Arc<Mutex<Vec<String>>>);
impl HostFetch for Unreachable {
    fn fetch(&self, request: HostRequest) -> HostFuture {
        self.0.lock().unwrap().push(format!("{} {}", request.method, request.url));
        Box::pin(async { Err::<RouteResponse, _>(HostFailure::BeforeDispatch("offline".into())) })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fresh_round_waits_for_the_ballot_without_touching_the_network() {
    let root = std::env::temp_dir().join(format!("zcashjs-voting-drive-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let db = VotingDb::open(root.join("voting.db").to_str().unwrap()).unwrap();
    db.set_wallet_id("wallet-1");
    let trusted = round::trusted_round(SOURCE, STATIC, DYNAMIC, ROUND_ID, ROUND).unwrap();
    let vote_end = trusted.vote_end_time;
    let binding = round::binding(&trusted, Network::Testnet, None);
    let host = Unreachable::default();
    let context = move || RoundHostContext {
        configured_helper_urls: vec!["https://helper.example".into()],
        now_seconds: vote_end.saturating_sub(86_400),
        ceremony_start_seconds: None,
        vote_end_time_seconds: Some(vote_end),
        vote_tree_node_urls: vec!["https://vote-node.example".into()],
        delegation: None,
        chain_policy: Default::default(),
        max_proof_concurrency: 1,
    };
    let report = drive::advance_round(
        Arc::new(db),
        Network::Testnet,
        vec!["https://vote-node.example".into()],
        Arc::new(HostRoute::new(host.clone())),
        HelperHealth::default(),
        binding,
        context,
        RoundDrivePolicy::default(),
        &ChainSubmissionControl::new(1),
    )
    .await
    .unwrap();
    let view = serde_json::to_value(RoundRunReportView::try_from(report).unwrap()).unwrap();
    // A fresh voting database: the driver needs the voter's choices on every
    // proposal in the authenticated roster before anything else, and touched
    // no network to find that out.
    assert_eq!(view["quiescence"]["kind"], "needs_ballot", "{view}");
    let roster: Vec<u64> = trusted_roster();
    assert_eq!(view["quiescence"]["open_proposals"], serde_json::json!(roster));
    assert!(view["failures"].as_array().unwrap().is_empty());
    assert!(host.0.lock().unwrap().is_empty(), "requests: {:?}", host.0.lock().unwrap());
    std::fs::remove_dir_all(&root).unwrap();
}

fn trusted_roster() -> Vec<u64> {
    round::trusted_round(SOURCE, STATIC, DYNAMIC, ROUND_ID, ROUND).unwrap().roster.iter().map(|p| p.proposal_id as u64).collect()
}
