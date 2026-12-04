//! The engine's HTTP client against local servers (#346): HTTP/1.1 in the clear, and
//! HTTP/1.1 and HTTP/2 over TLS (a test CA, trusted only by these tests' client).
use super::*;
use http_body_util::BodyExt;
use hyper::body::{Frame, Incoming};
use std::collections::VecDeque;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::task::Context;
use zcashjs_bindings_voting::zcash_voting::RoutePhase;

const CA: &[u8] = include_bytes!("ca.der");
const LEAF: &[u8] = include_bytes!("leaf.der");
const LEAF_KEY: &[u8] = include_bytes!("leaf.key.der");
const MIB: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    Plain,
    Http1Tls,
    Http2Tls,
}

/// What the server saw of one request.
#[derive(Clone, Debug)]
struct Seen {
    path: String,
    version: http::Version,
    headers: http::HeaderMap,
}

#[derive(Default)]
struct Log {
    seen: Mutex<Vec<Seen>>,
    connections: AtomicUsize,
    active: AtomicUsize,
    most_active: AtomicUsize,
}

struct Server {
    base: String,
    log: Arc<Log>,
    _runtime: tokio::runtime::Runtime,
}

impl Server {
    fn seen(&self) -> Vec<Seen> {
        self.log.seen.lock().unwrap().clone()
    }
}

/// A body sent without a length (chunked on HTTP/1.1), in pieces.
struct Chunks(VecDeque<Bytes>);
impl hyper::body::Body for Chunks {
    type Data = Bytes;
    type Error = std::convert::Infallible;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        Poll::Ready(self.0.pop_front().map(|chunk| Ok(Frame::data(chunk))))
    }
}

type Reply = http::Response<http_body_util::combinators::BoxBody<Bytes, std::convert::Infallible>>;

fn reply(
    status: u16,
    body: impl hyper::body::Body<Data = Bytes, Error = std::convert::Infallible> + Send + Sync + 'static,
) -> Reply {
    http::Response::builder()
        .status(status)
        .header("set-cookie", "session=tracked; Path=/")
        .body(body.boxed())
        .unwrap()
}

fn query(uri: &Uri, name: &str) -> Option<usize> {
    uri.query()?
        .split('&')
        .find_map(|pair| pair.strip_prefix(name)?.strip_prefix('=')?.parse().ok())
}

/// `n` bytes of a pattern that a dropped or reordered chunk would change.
fn pattern(n: usize, seed: u32) -> Vec<u8> {
    let mut state = seed;
    (0..n)
        .map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 24) as u8
        })
        .collect()
}

async fn handle(
    request: http::Request<Incoming>,
    log: Arc<Log>,
) -> Result<Reply, std::convert::Infallible> {
    let active = log.active.fetch_add(1, Ordering::SeqCst) + 1;
    log.most_active.fetch_max(active, Ordering::SeqCst);
    log.seen.lock().unwrap().push(Seen {
        path: request.uri().path().to_owned(),
        version: request.version(),
        headers: request.headers().clone(),
    });
    let uri = request.uri().clone();
    let response = match uri.path() {
        // The request body, returned as it arrived.
        "/echo" => {
            let body = request.into_body().collect().await.unwrap().to_bytes();
            reply(200, Full::new(body))
        }
        // `n` bytes of the pattern, with a Content-Length.
        "/bytes" => reply(
            200,
            Full::new(Bytes::from(pattern(query(&uri, "n").unwrap(), 7))),
        ),
        // `n` bytes in 64 KiB chunks, without a length.
        "/chunked" => {
            let body = pattern(query(&uri, "n").unwrap(), 7);
            reply(
                200,
                Chunks(body.chunks(64 * 1024).map(Bytes::copy_from_slice).collect()),
            )
        }
        "/redirect" => http::Response::builder()
            .status(302)
            .header("location", "/echo")
            .body(Full::new(Bytes::new()).boxed())
            .unwrap(),
        // Answers after `ms`.
        "/hold" => {
            tokio::time::sleep(Duration::from_millis(query(&uri, "ms").unwrap() as u64)).await;
            reply(200, Full::new(Bytes::from_static(b"held")))
        }
        // Never answers.
        "/never" => std::future::pending().await,
        _ => reply(404, Full::new(Bytes::new())),
    };
    log.active.fetch_sub(1, Ordering::SeqCst);
    Ok(response)
}

fn server(mode: Mode) -> Server {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let listener = runtime
        .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let log = Arc::new(Log::default());
    let acceptor = (mode != Mode::Plain).then(|| {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![rustls::pki_types::CertificateDer::from(LEAF.to_vec())],
                rustls::pki_types::PrivateKeyDer::Pkcs8(LEAF_KEY.to_vec().into()),
            )
            .unwrap();
        config.alpn_protocols = match mode {
            Mode::Http2Tls => vec![b"h2".to_vec(), b"http/1.1".to_vec()],
            _ => vec![b"http/1.1".to_vec()],
        };
        tokio_rustls::TlsAcceptor::from(Arc::new(config))
    });
    let served = Arc::clone(&log);
    runtime.spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            served.connections.fetch_add(1, Ordering::SeqCst);
            let log = Arc::clone(&served);
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let service =
                    hyper::service::service_fn(move |request| handle(request, Arc::clone(&log)));
                match acceptor {
                    None => {
                        let _ = hyper::server::conn::http1::Builder::new()
                            .serve_connection(TokioIo::new(tcp), service)
                            .await;
                    }
                    Some(acceptor) => {
                        let Ok(tls) = acceptor.accept(tcp).await else {
                            return;
                        };
                        if tls.get_ref().1.alpn_protocol() == Some(b"h2") {
                            let _ = hyper::server::conn::http2::Builder::new(TokioExecutor::new())
                                .initial_stream_window_size(4 * MIB as u32)
                                .initial_connection_window_size(8 * MIB as u32)
                                .serve_connection(TokioIo::new(tls), service)
                                .await;
                        } else {
                            let _ = hyper::server::conn::http1::Builder::new()
                                .serve_connection(TokioIo::new(tls), service)
                                .await;
                        }
                    }
                }
            });
        }
    });
    let scheme = if mode == Mode::Plain { "http" } else { "https" };
    // The certificate names localhost; the plain server is reached by address.
    let host = if mode == Mode::Plain {
        "127.0.0.1"
    } else {
        "localhost"
    };
    Server {
        base: format!("{scheme}://{host}:{port}"),
        log,
        _runtime: runtime,
    }
}

/// A client trusting only the test CA, with its own connections.
fn client() -> Arc<Client> {
    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(rustls::pki_types::CertificateDer::from(CA.to_vec()))
        .unwrap();
    Client::new(roots).unwrap()
}

struct Call {
    method: Method,
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    timeout: Duration,
    connect_timeout: Option<Duration>,
    max: usize,
}

fn get(url: impl Into<String>) -> Call {
    Call {
        method: Method::GET,
        url: url.into(),
        headers: Vec::new(),
        body: Vec::new(),
        timeout: Duration::from_secs(30),
        connect_timeout: None,
        max: 8 * MIB,
    }
}

/// Performs `call` as zcash_voting does, on a runtime of its own (as the driver's thread
/// is): the outcome, and whether the route said the request was dispatched.
async fn perform(route: &NativeRoute, call: Call) -> (Result<RouteResponse, RouteError>, bool) {
    let dispatched = AtomicBool::new(false);
    let hook = || dispatched.store(true, Ordering::SeqCst);
    let outcome = route
        .execute(
            RouteRequest {
                method: call.method,
                url: &call.url,
                headers: &call.headers,
                body: call.body,
                timeout: call.timeout,
                connect_timeout: call.connect_timeout,
                max_response_bytes: call.max,
            },
            &hook,
        )
        .await;
    (outcome, dispatched.load(Ordering::SeqCst))
}

fn block_on<T>(future: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(future)
}

fn route(limit: usize, client: &Arc<Client>) -> NativeRoute {
    NativeRoute::with_client(Net::new(limit), Arc::clone(client))
}

#[test]
fn bodies_cross_intact_both_ways_up_to_8_mib_on_every_protocol() {
    for mode in [Mode::Plain, Mode::Http1Tls, Mode::Http2Tls] {
        let server = server(mode);
        let client = client();
        let route = route(16, &client);
        block_on(async {
            // An 8 MiB upload, echoed back: every byte, in order, both ways.
            let upload = pattern(8 * MIB, 1);
            let (outcome, dispatched) = perform(
                &route,
                Call {
                    method: Method::POST,
                    body: upload.clone(),
                    headers: vec![("content-type".into(), "application/octet-stream".into())],
                    ..get(format!("{}/echo", server.base))
                },
            )
            .await;
            let response = outcome.unwrap_or_else(|e| panic!("{mode:?}: {e:?}"));
            assert!(dispatched);
            assert_eq!(response.status, 200);
            assert_eq!(response.body.len(), upload.len(), "{mode:?}");
            assert!(response.body == upload, "{mode:?}: the echoed body differs");
            // A response of exactly the limit, with and without a length.
            for path in ["bytes", "chunked"] {
                let (outcome, _) =
                    perform(&route, get(format!("{}/{path}?n={}", server.base, 8 * MIB))).await;
                let response = outcome.unwrap_or_else(|e| panic!("{mode:?} {path}: {e:?}"));
                assert!(response.body == pattern(8 * MIB, 7), "{mode:?} {path}");
            }
            // A PIR query's size.
            let query = pattern(1_600_000, 3);
            let (outcome, _) = perform(
                &route,
                Call {
                    method: Method::POST,
                    body: query.clone(),
                    ..get(format!("{}/echo", server.base))
                },
            )
            .await;
            assert!(outcome.unwrap().body == query);
        });
        let seen = server.seen();
        let expected = if mode == Mode::Http2Tls {
            http::Version::HTTP_2
        } else {
            http::Version::HTTP_11
        };
        assert!(seen.iter().all(|s| s.version == expected), "{mode:?}");
        // One connection served them all, one after another (HTTP/1.1) or multiplexed (HTTP/2).
        assert_eq!(server.log.connections.load(Ordering::SeqCst), 1, "{mode:?}");
        assert_eq!(client.pooled_count(), 1, "{mode:?}");
    }
}

#[test]
fn no_cookie_is_stored_or_sent_and_forbidden_headers_are_dropped() {
    for mode in [Mode::Plain, Mode::Http2Tls] {
        let server = server(mode);
        let client = client();
        let route = route(16, &client);
        block_on(async {
            for _ in 0..2 {
                let (outcome, _) = perform(
                    &route,
                    Call {
                        headers: vec![
                            ("x-protocol".into(), "kept".into()),
                            ("cookie".into(), "from=engine".into()),
                            ("referer".into(), "https://example.com/".into()),
                            ("origin".into(), "https://example.com".into()),
                            ("host".into(), "elsewhere.example".into()),
                            ("proxy-authorization".into(), "secret".into()),
                        ],
                        ..get(format!("{}/bytes?n=4", server.base))
                    },
                )
                .await;
                let response = outcome.unwrap();
                // The server set a cookie; the engine never sees it.
                assert!(
                    response
                        .headers
                        .iter()
                        .all(|(name, _)| !name.eq_ignore_ascii_case("set-cookie"))
                );
            }
        });
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        for request in seen {
            for name in ["cookie", "referer", "origin", "proxy-authorization"] {
                assert!(!request.headers.contains_key(name), "{mode:?}: {name} sent");
            }
            assert_eq!(request.headers["x-protocol"], "kept");
            if mode == Mode::Plain {
                assert_eq!(
                    request.headers["host"],
                    server.base.trim_start_matches("http://")
                );
            }
        }
    }
}

#[test]
fn a_redirect_is_returned_as_received_never_followed() {
    for mode in [Mode::Plain, Mode::Http2Tls] {
        let server = server(mode);
        let client = client();
        let route = route(16, &client);
        let (outcome, dispatched) = block_on(perform(
            &route,
            Call {
                method: Method::POST,
                body: b"share".to_vec(),
                ..get(format!("{}/redirect", server.base))
            },
        ));
        let response = outcome.unwrap();
        assert_eq!(response.status, 302, "{mode:?}");
        assert!(
            response
                .headers
                .iter()
                .any(|(name, value)| name == "location" && value == "/echo"),
            "{mode:?}: {:?}",
            response.headers
        );
        assert!(dispatched);
        let paths: Vec<String> = server.seen().into_iter().map(|s| s.path).collect();
        assert_eq!(paths, ["/redirect"], "{mode:?}: the redirect was followed");
    }
}

#[test]
fn a_body_past_its_limit_is_refused() {
    let server = server(Mode::Plain);
    let client = client();
    let route = route(16, &client);
    block_on(async {
        for path in ["bytes", "chunked"] {
            let (outcome, _) = perform(
                &route,
                Call {
                    max: 1024 * 1024 - 1,
                    ..get(format!("{}/{path}?n={}", server.base, MIB))
                },
            )
            .await;
            let error = outcome.unwrap_err();
            assert_eq!(error.phase, RoutePhase::ResponseRead, "{path}");
            assert!(error.message.contains("exceeds"), "{path}: {error:?}");
        }
    });
}

#[test]
fn deadlines_bound_the_whole_request_and_connection_setup() {
    let server = server(Mode::Http2Tls);
    let client = client();
    let route = route(16, &client);
    block_on(async {
        // No response: the request fails at its deadline, possibly delivered.
        let started = Instant::now();
        let (outcome, dispatched) = perform(
            &route,
            Call {
                timeout: Duration::from_millis(400),
                ..get(format!("{}/never", server.base))
            },
        )
        .await;
        let error = outcome.unwrap_err();
        assert_eq!(error.phase, RoutePhase::AfterDispatch, "{error:?}");
        assert!(dispatched);
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        // A server that accepts but never completes the TLS handshake: connection setup
        // stops at its budget, and the request was never sent.
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = silent.local_addr().unwrap().port();
        let started = Instant::now();
        let (outcome, dispatched) = perform(
            &route,
            Call {
                timeout: Duration::from_secs(20),
                connect_timeout: Some(Duration::from_millis(300)),
                ..get(format!("https://localhost:{port}/echo"))
            },
        )
        .await;
        let error = outcome.unwrap_err();
        assert_eq!(error.phase, RoutePhase::BeforeDispatch, "{error:?}");
        assert!(!dispatched);
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(250) && elapsed < Duration::from_secs(3),
            "{elapsed:?}"
        );
        drop(silent);
    });
    assert!(route.enforces_connect_timeout());
}

#[test]
fn cancelling_the_run_fails_waiting_in_flight_and_later_requests() {
    let server = server(Mode::Http2Tls);
    let client = client();
    let net = Net::new(1);
    let route = NativeRoute::with_client(Arc::clone(&net), Arc::clone(&client));
    block_on(async {
        let started = Instant::now();
        // Limit 1: the first request holds the run's slot, the second waits for it.
        let in_flight = perform(&route, get(format!("{}/never", server.base)));
        let waiting = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            perform(&route, get(format!("{}/echo", server.base))).await
        };
        let cancel = async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            net.cancel();
        };
        let ((first, first_sent), (second, second_sent), ()) =
            tokio::join!(in_flight, waiting, cancel);
        let first = first.unwrap_err();
        assert_eq!(first.phase, RoutePhase::AfterDispatch, "{first:?}");
        assert!(first.message.contains("cancelled") && first_sent);
        let second = second.unwrap_err();
        assert_eq!(second.phase, RoutePhase::BeforeDispatch, "{second:?}");
        assert!(!second_sent);
        assert!(started.elapsed() < Duration::from_secs(3));
        // Later requests fail at once, never sent.
        let (later, sent) = perform(&route, get(format!("{}/echo", server.base))).await;
        assert_eq!(later.unwrap_err().phase, RoutePhase::BeforeDispatch);
        assert!(!sent);
    });
    let paths: Vec<String> = server.seen().into_iter().map(|s| s.path).collect();
    assert_eq!(
        paths,
        ["/never"],
        "only the request in flight reached the server"
    );
}

#[test]
fn a_run_performs_at_most_its_limit_at_once() {
    for (mode, limit) in [(Mode::Plain, 3), (Mode::Http2Tls, 4)] {
        let server = server(mode);
        let client = client();
        let route = route(limit, &client);
        block_on(async {
            let calls: Vec<_> = (0..12)
                .map(|_| perform(&route, get(format!("{}/hold?ms=150", server.base))))
                .collect();
            let mut outcomes = Vec::new();
            // Polled together, as the driver's parallel share posts are.
            let mut calls: Vec<_> = calls.into_iter().map(Box::pin).collect();
            std::future::poll_fn(|cx| {
                calls.retain_mut(|call| match call.as_mut().poll(cx) {
                    Poll::Ready(outcome) => {
                        outcomes.push(outcome);
                        false
                    }
                    Poll::Pending => true,
                });
                if calls.is_empty() {
                    Poll::Ready(())
                } else {
                    Poll::Pending
                }
            })
            .await;
            assert!(
                outcomes
                    .iter()
                    .all(|(o, _)| o.as_ref().is_ok_and(|r| r.body == b"held"))
            );
        });
        let most = server.log.most_active.load(Ordering::SeqCst);
        assert!(most <= limit && most >= 2, "{mode:?}: {most} at once");
    }
}

#[test]
fn unusable_urls_and_untrusted_servers_fail_before_dispatch() {
    let server = server(Mode::Http2Tls);
    let client = client();
    let route = route(16, &client);
    block_on(async {
        for url in [
            "ftp://localhost/x".to_string(),
            "https://user:pass@localhost/x".to_string(),
            "not a url".to_string(),
        ] {
            let (outcome, dispatched) = perform(&route, get(url.clone())).await;
            assert_eq!(
                outcome.unwrap_err().phase,
                RoutePhase::BeforeDispatch,
                "{url}"
            );
            assert!(!dispatched, "{url}");
        }
        // The process's client trusts Mozilla's roots only, not the test CA.
        let shared = NativeRoute::new(Net::new(1));
        let (outcome, dispatched) = perform(&shared, get(format!("{}/echo", server.base))).await;
        let error = outcome.unwrap_err();
        assert_eq!(error.phase, RoutePhase::BeforeDispatch, "{error:?}");
        assert!(error.message.contains("TLS"), "{error:?}");
        assert!(!dispatched);
        // Nothing listens here.
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let (outcome, dispatched) = perform(&route, get(format!("http://127.0.0.1:{port}/"))).await;
        assert_eq!(outcome.unwrap_err().phase, RoutePhase::BeforeDispatch);
        assert!(!dispatched);
    });
    assert!(server.seen().is_empty());
}

/// Starts the host's GET `id` for `url` and waits for its outcome.
fn host_get(
    id: &str,
    url: String,
    timeout: Duration,
    client: &Arc<Client>,
) -> Result<Vec<u8>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    start_get_with(id, url, timeout, Arc::clone(client), move |outcome| {
        tx.send(outcome).unwrap()
    });
    rx.recv_timeout(Duration::from_secs(10)).unwrap()
}

#[test]
fn host_gets_return_2xx_bodies_and_refuse_redirects_without_cookies() {
    for mode in [Mode::Plain, Mode::Http2Tls] {
        let server = server(mode);
        let client = client();
        let id = format!("gets-{mode:?}");
        let url = |path: &str| format!("{}{path}", server.base);
        // Twice under one id: it is free again once its GET has ended. The server set a
        // cookie the first time; nothing sends it back.
        for _ in 0..2 {
            let body = host_get(&id, url("/bytes?n=5"), Duration::from_secs(10), &client);
            assert_eq!(body.unwrap(), pattern(5, 7), "{mode:?}");
        }
        let error = host_get(&id, url("/redirect"), Duration::from_secs(10), &client).unwrap_err();
        assert_eq!(
            error,
            format!("TRANSPORT_ERROR: {}: redirected.", url("/redirect"))
        );
        let error = host_get(&id, url("/missing"), Duration::from_secs(10), &client).unwrap_err();
        assert_eq!(
            error,
            format!("TRANSPORT_ERROR: {}: HTTP 404", url("/missing"))
        );
        let seen = server.seen();
        let paths: Vec<&str> = seen.iter().map(|s| s.path.as_str()).collect();
        assert_eq!(
            paths,
            ["/bytes", "/bytes", "/redirect", "/missing"],
            "{mode:?}: a redirect was followed"
        );
        for request in &seen {
            for name in ["cookie", "referer", "origin"] {
                assert!(!request.headers.contains_key(name), "{mode:?}: {name} sent");
            }
        }
    }
}

#[test]
fn a_host_get_stops_at_its_deadline_or_when_cancelled_by_its_id() {
    let server = server(Mode::Plain);
    let client = client();
    let never = format!("{}/never", server.base);
    let started = Instant::now();
    let error = host_get(
        "deadline",
        never.clone(),
        Duration::from_millis(300),
        &client,
    )
    .unwrap_err();
    assert!(
        error.starts_with(&format!("TRANSPORT_ERROR: {never}: ")),
        "{error}"
    );
    assert!(started.elapsed() < Duration::from_secs(3));

    let (tx, rx) = std::sync::mpsc::channel();
    let sender = tx.clone();
    start_get_with(
        "cancelled",
        never.clone(),
        Duration::from_secs(30),
        Arc::clone(&client),
        move |outcome| sender.send(outcome).unwrap(),
    );
    while server.seen().len() < 2 {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the GET never arrived"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    // An id in use is refused.
    let sender = tx.clone();
    start_get_with(
        "cancelled",
        never.clone(),
        Duration::from_secs(30),
        Arc::clone(&client),
        move |outcome| sender.send(outcome).unwrap(),
    );
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        Err("INVALID_ARGUMENT".into())
    );
    let cancelled = Instant::now();
    assert!(cancel_get("cancelled"));
    let error = rx
        .recv_timeout(Duration::from_secs(5))
        .unwrap()
        .unwrap_err();
    assert!(
        error.starts_with(&format!("TRANSPORT_ERROR: {never}: ")) && error.contains("cancelled"),
        "{error}"
    );
    assert!(cancelled.elapsed() < Duration::from_secs(3));
    // Ended: nothing is left to cancel.
    assert!(!cancel_get("cancelled"));
}

/// The host's GETs (#348, #371) carry bodies of every size the driver's do intact, never
/// send a cookie the server set, and refuse a URL the client cannot use before sending.
#[test]
fn host_gets_carry_large_bodies_and_refuse_unusable_urls() {
    let server = server(Mode::Plain);
    let client = client();
    for (id, path) in [("large", "bytes"), ("chunked", "chunked")] {
        let body = host_get(
            id,
            format!("{}/{path}?n={}", server.base, 8 * MIB),
            Duration::from_secs(10),
            &client,
        );
        assert_eq!(body.unwrap(), pattern(8 * MIB, 7), "{path}");
    }
    assert!(
        server
            .seen()
            .iter()
            .all(|seen| !seen.headers.contains_key("cookie"))
    );
    let url = "ftp://example.invalid/".to_string();
    let error = host_get("unusable", url.clone(), Duration::from_secs(10), &client).unwrap_err();
    assert!(
        error.starts_with(&format!("TRANSPORT_ERROR: {url}: ")),
        "{error}"
    );
    assert_eq!(server.seen().len(), 2, "nothing else was sent");
}
