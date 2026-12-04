//! zcash_voting's round driver over HostRoute, from durable state.
use std::sync::{Arc, Mutex};

use zcash_voting::prelude::{
    ChainSubmissionControl, HelperHealth, NoopRoundDriveReporter, RoundDrivePolicy,
    RoundHostContext, VotingDb,
};
use zcash_voting::{wire::RoundRunReportView, Network, RouteResponse};
use zcashjs_bindings_voting::{
    drive, progress, round,
    route::{HostFailure, HostFetch, HostFuture, HostRequest, HostRoute},
};

const STATIC: &[u8] = include_bytes!("fixtures/stage-static-voting-config.json");
const DYNAMIC: &[u8] = include_bytes!("fixtures/stage-dynamic-voting-config.json");
const ROUND: &[u8] = include_bytes!("fixtures/stage-round.json");
const SOURCE: &str = "https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f";
const ROUND_ID: &str = "feb05137d34830ee7af826965b187bab1ee427f1db7af99df9bfade66331a72d";

#[derive(Clone, Default)]
struct Unreachable(Arc<Mutex<Vec<String>>>);
impl HostFetch for Unreachable {
    fn fetch(&self, request: HostRequest) -> HostFuture {
        self.0
            .lock()
            .unwrap()
            .push(format!("{} {}", request.method, request.url));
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
    let events = progress::Reporter::new("drive-test");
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
        &events,
    )
    .await
    .unwrap();
    // The run's events wait on its channel until the host takes them (#295).
    let taken: serde_json::Value =
        serde_json::from_str(&progress::take("drive-test").unwrap()).unwrap();
    assert_eq!(taken["events"][0]["kind"], "plan_refreshed", "{taken}");
    assert_eq!(taken["ended"], false);
    drop(events);
    let last: serde_json::Value =
        serde_json::from_str(&progress::take("drive-test").unwrap()).unwrap();
    assert_eq!(last["ended"], true, "{last}");
    assert!(
        progress::take("drive-test").is_none(),
        "an ended channel is gone once taken"
    );
    let view = serde_json::to_value(RoundRunReportView::try_from(report).unwrap()).unwrap();
    // A fresh voting database: the driver needs the voter's choices on every
    // proposal in the authenticated roster before anything else, and touched
    // no network to find that out.
    assert_eq!(view["quiescence"]["kind"], "needs_ballot", "{view}");
    let roster: Vec<u64> = trusted_roster();
    assert_eq!(
        view["quiescence"]["open_proposals"],
        serde_json::json!(roster)
    );
    assert!(view["failures"].as_array().unwrap().is_empty());
    assert!(
        host.0.lock().unwrap().is_empty(),
        "requests: {:?}",
        host.0.lock().unwrap()
    );
    std::fs::remove_dir_all(&root).unwrap();
}

fn trusted_roster() -> Vec<u64> {
    round::trusted_round(SOURCE, STATIC, DYNAMIC, ROUND_ID, ROUND)
        .unwrap()
        .roster
        .iter()
        .map(|p| p.proposal_id as u64)
        .collect()
}

fn fresh_db(name: &str) -> (std::path::PathBuf, Arc<VotingDb>) {
    let root = std::env::temp_dir().join(format!("zcashjs-voting-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let db = VotingDb::open(root.join("voting.db").to_str().unwrap()).unwrap();
    db.set_wallet_id("wallet-1");
    (root, Arc::new(db))
}

async fn quiescence(db: &Arc<VotingDb>) -> serde_json::Value {
    let trusted = round::trusted_round(SOURCE, STATIC, DYNAMIC, ROUND_ID, ROUND).unwrap();
    let vote_end = trusted.vote_end_time;
    let report = drive::advance_round(
        Arc::clone(db),
        Network::Testnet,
        vec!["https://vote-node.example".into()],
        Arc::new(HostRoute::new(Unreachable::default())),
        HelperHealth::default(),
        round::binding(&trusted, Network::Testnet, None),
        move || RoundHostContext {
            configured_helper_urls: vec!["https://helper.example".into()],
            now_seconds: vote_end.saturating_sub(86_400),
            ceremony_start_seconds: None,
            vote_end_time_seconds: Some(vote_end),
            vote_tree_node_urls: vec!["https://vote-node.example".into()],
            delegation: None,
            chain_policy: Default::default(),
            max_proof_concurrency: 1,
        },
        RoundDrivePolicy::default(),
        &ChainSubmissionControl::new(1),
        &NoopRoundDriveReporter {},
    )
    .await
    .unwrap();
    serde_json::to_value(RoundRunReportView::try_from(report).unwrap()).unwrap()["quiescence"]
        .clone()
}

fn ballot(db: &Arc<VotingDb>, choices: &str) -> Result<String, String> {
    let trusted = round::trusted_round(SOURCE, STATIC, DYNAMIC, ROUND_ID, ROUND).unwrap();
    drive::set_ballot(
        Arc::clone(db),
        Network::Testnet,
        vec!["https://vote-node.example".into()],
        Arc::new(HostRoute::new(Unreachable::default())),
        round::binding(&trusted, Network::Testnet, None),
        choices,
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn a_complete_ballot_moves_the_round_past_needs_ballot() {
    let (root, db) = fresh_db("ballot");
    let trusted = round::trusted_round(SOURCE, STATIC, DYNAMIC, ROUND_ID, ROUND).unwrap();
    round::ensure(&db, Network::Testnet, &trusted, "staging round").unwrap();
    round::ensure(&db, Network::Testnet, &trusted, "staging round").unwrap(); // idempotent
    let choices: Vec<serde_json::Value> = trusted_roster()
        .iter()
        .map(|id| serde_json::json!({"proposalId": id, "option": 0}))
        .collect();
    ballot(&db, &serde_json::to_string(&choices).unwrap()).unwrap();
    let after = quiescence(&db).await;
    // Next the wallet sets up its delegation bundles.
    assert_eq!(after["kind"], "needs_bundle_setup", "{after}");
    assert!(
        after["open_proposals"]
            .as_array()
            .is_none_or(|open| open.is_empty()),
        "{after}"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ballot_naming_an_unknown_proposal_writes_nothing() {
    let (root, db) = fresh_db("bad-ballot");
    round::ensure(
        &db,
        Network::Testnet,
        &round::trusted_round(SOURCE, STATIC, DYNAMIC, ROUND_ID, ROUND).unwrap(),
        "staging round",
    )
    .unwrap();
    let first = trusted_roster()[0];
    let error = ballot(
        &db,
        &format!(r#"[{{"proposalId":{first},"option":0}},{{"proposalId":99,"option":0}}]"#),
    )
    .unwrap_err();
    assert!(error.contains("99"), "{error}");
    assert_eq!(ballot(&db, "not json").unwrap_err(), "INVALID_ARGUMENT");
    // The valid first decision was not written either.
    let after = quiescence(&db).await;
    assert_eq!(after["kind"], "needs_ballot");
    assert_eq!(after["open_proposals"], serde_json::json!(trusted_roster()));
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_round_without_shares_has_nothing_to_track() {
    let (root, db) = fresh_db("track");
    let trusted = round::trusted_round(SOURCE, STATIC, DYNAMIC, ROUND_ID, ROUND).unwrap();
    round::ensure(&db, Network::Testnet, &trusted, "track").unwrap();
    let host = Unreachable::default();
    let report = drive::track_shares(
        Arc::clone(&db),
        Arc::new(HostRoute::new(host.clone())),
        vec!["https://helper.example".into()],
        ROUND_ID,
        trusted.vote_end_time.saturating_sub(86_400),
        Some(trusted.vote_end_time),
        &|| false,
    )
    .await
    .unwrap();
    assert_eq!(report.unconfirmed_at_entry, Some(0));
    assert_eq!(report.next_delay_seconds, None);
    assert!(host.0.lock().unwrap().is_empty());
    std::fs::remove_dir_all(&root).unwrap();
}
