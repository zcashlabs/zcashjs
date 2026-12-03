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
            let transport = HyperTransport::with_route(HostRoute::new(Queue::new("thread-test")));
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
        if let Some(next) = next_request("thread-test") {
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
        "thread-test",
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
        "thread-test",
        id,
        Ok(RouteResponse {
            status: 200,
            headers: vec![],
            body: vec![]
        })
    ));
}

/// #109: each run has its own channel, and requests nobody waits for are never performed.
#[test]
fn polled_channels_keep_runs_apart_and_drop_abandoned_requests() {
    use zcashjs_bindings_voting::route::{close, next_request, reply, Queue};
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let post = |channel: &'static str, url: &'static str| {
        let transport = HyperTransport::with_route(HostRoute::new(Queue::new(channel)));
        async move {
            transport
                .post_json(url, b"{}".to_vec(), Duration::from_secs(10))
                .await
        }
    };
    runtime.block_on(async {
        // A's request is only visible on A's channel.
        let a = tokio::spawn(post("run-a", "https://a.example/vote"));
        tokio::task::yield_now().await;
        let mut taken = None;
        for _ in 0..200 {
            assert!(
                next_request("run-b").is_none(),
                "run B took run A's request"
            );
            if let Some(next) = next_request("run-a") {
                taken = Some(next);
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let (id, request) = taken.expect("run A's request");
        assert_eq!(request.url, "https://a.example/vote");
        assert!(!reply(
            "run-b",
            id,
            Ok(RouteResponse {
                status: 200,
                headers: vec![],
                body: b"{}".to_vec()
            })
        ));
        assert!(reply(
            "run-a",
            id,
            Ok(RouteResponse {
                status: 200,
                headers: vec![],
                body: b"{}".to_vec()
            })
        ));
        assert_eq!(a.await.unwrap().unwrap().status(), 200);

        // A request whose waiter is gone is dropped, not handed to the host.
        let abandoned = tokio::spawn(post("run-c", "https://c.example/vote"));
        // Let the request reach the queue (the single-threaded runtime runs it now).
        tokio::time::sleep(Duration::from_millis(20)).await;
        abandoned.abort();
        let _ = abandoned.await;
        assert!(
            next_request("run-c").is_none(),
            "an abandoned request was performed"
        );

        // Closing a channel drops whatever it still holds.
        let pending = tokio::spawn(post("run-d", "https://d.example/vote"));
        tokio::time::sleep(Duration::from_millis(20)).await;
        close("run-d");
        assert!(next_request("run-d").is_none());
        assert!(
            pending.await.unwrap().is_err(),
            "the dropped request fails its waiter"
        );
    });
}

/// #297: cancelling a channel ends the driver's network waits at once: requests the host
/// has not taken fail as never sent, one it is performing as possibly delivered, and later
/// requests fail without reaching the host.
#[test]
fn a_cancelled_channel_fails_its_requests_at_once() {
    use zcashjs_bindings_voting::route::{cancel, close, next_request, reply, Queue};
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let route = Arc::new(HostRoute::new(Queue::new("run-cancel")));
    let execute = |route: Arc<HostRoute<Queue>>, url: &'static str| async move {
        let headers: Vec<(String, String)> = vec![];
        route
            .execute(
                RouteRequest {
                    method: http::Method::POST,
                    url,
                    headers: &headers,
                    body: b"{}".to_vec(),
                    timeout: Duration::from_secs(60),
                    connect_timeout: None,
                    max_response_bytes: 1024,
                },
                &|| {},
            )
            .await
    };
    runtime.block_on(async {
        let taken = tokio::spawn(execute(Arc::clone(&route), "https://a.example/taken"));
        let waiting = tokio::spawn(execute(Arc::clone(&route), "https://a.example/waiting"));
        tokio::time::sleep(Duration::from_millis(20)).await;
        let (id, request) = next_request("run-cancel").expect("the first request");
        assert_eq!(request.url, "https://a.example/taken");
        let started = std::time::Instant::now();
        cancel("run-cancel");
        let taken = taken.await.unwrap().unwrap_err();
        let waiting = waiting.await.unwrap().unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(taken.phase, RoutePhase::AfterDispatch, "{taken:?}");
        assert_eq!(waiting.phase, RoutePhase::BeforeDispatch, "{waiting:?}");
        assert!(next_request("run-cancel").is_none());
        assert!(
            !reply(
                "run-cancel",
                id,
                Ok(RouteResponse {
                    status: 200,
                    headers: vec![],
                    body: vec![]
                })
            ),
            "a late answer finds no waiter"
        );
        let later = execute(Arc::clone(&route), "https://a.example/later")
            .await
            .unwrap_err();
        assert_eq!(later.phase, RoutePhase::BeforeDispatch);
        assert!(
            next_request("run-cancel").is_none(),
            "never handed to the host"
        );
        close("run-cancel");
    });
}
