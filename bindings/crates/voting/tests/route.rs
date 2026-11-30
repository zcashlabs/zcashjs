//! HostRoute against zcash_voting's RouteHttp contract, directly and through
//! the SDK's own HyperTransport adapter.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use zcash_voting::{
    HelperTransport, HelperTransportError, HyperTransport, RouteHttp, RoutePhase, RouteRequest,
    RouteResponse,
};
use zcashjs_bindings_voting::route::{HostFailure, HostFetch, HostFuture, HostRequest, HostRoute};

type Reply = Arc<dyn Fn(&HostRequest) -> Result<RouteResponse, HostFailure> + Send + Sync>;

#[derive(Clone)]
struct FakeHost {
    seen: Arc<Mutex<Vec<HostRequest>>>,
    dispatched_first: Arc<AtomicBool>,
    dispatched: Arc<AtomicBool>,
    reply: Reply,
}

impl FakeHost {
    fn new(
        reply: impl Fn(&HostRequest) -> Result<RouteResponse, HostFailure> + Send + Sync + 'static,
    ) -> Self {
        Self {
            seen: Arc::default(),
            dispatched_first: Arc::new(AtomicBool::new(true)),
            dispatched: Arc::default(),
            reply: Arc::new(reply),
        }
    }
}

impl HostFetch for FakeHost {
    fn fetch(&self, request: HostRequest) -> HostFuture {
        if !self.dispatched.load(Ordering::SeqCst) {
            self.dispatched_first.store(false, Ordering::SeqCst);
        }
        let reply = (self.reply)(&request);
        self.seen.lock().unwrap().push(request);
        Box::pin(async move { reply })
    }
}

fn ok(status: u16, body: &[u8]) -> Result<RouteResponse, HostFailure> {
    Ok(RouteResponse {
        status,
        headers: vec![("content-type".into(), "application/json".into())],
        body: body.to_vec(),
    })
}

async fn execute(
    route: &HostRoute<FakeHost>,
    host: &FakeHost,
    max_response_bytes: usize,
) -> Result<RouteResponse, zcash_voting::RouteError> {
    let dispatched = Arc::clone(&host.dispatched);
    let hook = move || dispatched.store(true, Ordering::SeqCst);
    let headers = vec![("x-test".to_string(), "1".to_string())];
    route
        .execute(
            RouteRequest {
                method: http::Method::POST,
                url: "https://helper.example/share",
                headers: &headers,
                body: b"{}".to_vec(),
                timeout: Duration::from_secs(5),
                connect_timeout: None,
                max_response_bytes,
            },
            &hook,
        )
        .await
}

#[tokio::test]
async fn hands_the_request_over_after_the_dispatch_hook() {
    let host = FakeHost::new(|_| ok(200, b"{\"ok\":true}"));
    let route = HostRoute::new(host.clone());
    let response = execute(&route, &host, 1024).await.unwrap();
    assert_eq!(response.status, 200);
    assert!(
        host.dispatched_first.load(Ordering::SeqCst),
        "host saw the request before the dispatch hook ran"
    );
    let seen = host.seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        (
            seen[0].method.as_str(),
            seen[0].url.as_str(),
            seen[0].body.as_slice()
        ),
        ("POST", "https://helper.example/share", b"{}".as_slice())
    );
    assert_eq!(
        seen[0].headers,
        vec![("x-test".to_string(), "1".to_string())]
    );
    assert_eq!(
        (seen[0].timeout_ms, seen[0].max_response_bytes),
        (5000, 1024)
    );
}

#[tokio::test]
async fn host_failures_keep_their_phase_and_the_body_ceiling_holds() {
    for (failure, phase) in [
        (
            HostFailure::BeforeDispatch("offline".into()),
            RoutePhase::BeforeDispatch,
        ),
        (
            HostFailure::AfterDispatch("reset".into()),
            RoutePhase::AfterDispatch,
        ),
        (
            HostFailure::ResponseRead("truncated".into()),
            RoutePhase::ResponseRead,
        ),
    ] {
        let host = FakeHost::new(move |_| Err(failure.clone()));
        assert_eq!(
            execute(&HostRoute::new(host.clone()), &host, 1024)
                .await
                .unwrap_err()
                .phase,
            phase
        );
    }
    let host = FakeHost::new(|_| ok(200, &[0u8; 2048]));
    assert_eq!(
        execute(&HostRoute::new(host.clone()), &host, 1024)
            .await
            .unwrap_err()
            .phase,
        RoutePhase::ResponseRead
    );
}

#[tokio::test]
async fn helper_posts_through_the_sdk_adapter_reach_the_host() {
    let host = FakeHost::new(|_| ok(200, b"{\"accepted\":true}"));
    let transport = HyperTransport::with_route(HostRoute::new(host.clone()));
    let response = transport
        .post_json(
            "https://helper.example/share",
            b"{\"share\":1}".to_vec(),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert_eq!(
        (response.status(), response.body()),
        (200, b"{\"accepted\":true}".as_slice())
    );
    let seen = host.seen.lock().unwrap();
    assert_eq!(
        (
            seen[0].method.as_str(),
            seen[0].url.as_str(),
            seen[0].body.as_slice()
        ),
        (
            "POST",
            "https://helper.example/share",
            b"{\"share\":1}".as_slice()
        )
    );
}

#[tokio::test]
async fn a_failure_after_handover_is_never_reported_as_safe_to_retry() {
    for failure in [
        HostFailure::AfterDispatch("reset".into()),
        HostFailure::BeforeDispatch("offline".into()),
    ] {
        let host = FakeHost::new(move |_| Err(failure.clone()));
        let transport = HyperTransport::with_route(HostRoute::new(host));
        let error = transport
            .post_json(
                "https://helper.example/share",
                b"{}".to_vec(),
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(error, HelperTransportError::Ambiguous(_)),
            "expected an ambiguous failure, got {error:?}"
        );
    }
}

#[test]
fn the_pir_fleet_for_a_staging_config_is_built_without_any_request() {
    let source = "https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f";
    let json = zcashjs_bindings_voting::config::resolve_dynamic(
        source,
        include_bytes!("fixtures/stage-static-voting-config.json"),
        include_bytes!("fixtures/stage-dynamic-voting-config.json"),
        None,
    )
    .unwrap();
    let config: zcash_voting::config::ResolvedVotingConfig = serde_json::from_str(&json).unwrap();
    let host = FakeHost::new(|_| panic!("building the fleet must not send a request"));
    zcashjs_bindings_voting::route::pir_fleet(&config, Arc::new(HostRoute::new(host.clone())))
        .unwrap();
    assert!(host.seen.lock().unwrap().is_empty());
}

#[test]
fn a_polled_host_answers_requests_made_on_another_thread() {
    use zcashjs_bindings_voting::route::{next_request, reply, Queue};
    // The SDK's helper POST waits on its thread while "JavaScript" (this
    // thread) takes the request from the queue and answers it.
    let caller = std::thread::spawn(|| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let transport = HyperTransport::with_route(HostRoute::new(Queue));
            transport
                .post_json(
                    "https://helper.example/share",
                    b"{\"share\":7}".to_vec(),
                    Duration::from_secs(10),
                )
                .await
        })
    });
    let (id, request) = loop {
        if let Some(next) = next_request() {
            break next;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    assert_eq!(
        (
            request.method.as_str(),
            request.url.as_str(),
            request.body.as_slice()
        ),
        (
            "POST",
            "https://helper.example/share",
            b"{\"share\":7}".as_slice()
        )
    );
    assert!(reply(
        id,
        Ok(RouteResponse {
            status: 200,
            headers: vec![],
            body: b"{\"accepted\":true}".to_vec()
        })
    ));
    let response = caller.join().unwrap().unwrap();
    assert_eq!(
        (response.status(), response.body()),
        (200, b"{\"accepted\":true}".as_slice())
    );
    // A second answer finds nothing waiting.
    assert!(!reply(
        id,
        Ok(RouteResponse {
            status: 200,
            headers: vec![],
            body: vec![]
        })
    ));
}
