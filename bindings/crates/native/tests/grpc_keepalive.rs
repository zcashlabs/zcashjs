//! HTTP/2 keepalive of the native gRPC transport (#375), in its own process because it
//! shortens the keepalive for every connection: a local HTTP/2 server behind a proxy that
//! can stop forwarding, which leaves the client's connection half-open, as a phone's is
//! after a network change.
use bytes::Bytes;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zcashjs_bindings_native::grpc::{self, Keepalive};
use zcashjs_bindings_native::wire::{self, Value};

const INTERVAL: Duration = Duration::from_millis(300);
const TIMEOUT: Duration = Duration::from_millis(400);
const CALM: Duration = Duration::from_millis(3000);
const SLACK: Duration = Duration::from_millis(700);

fn setup() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        grpc::set_keepalive(Keepalive {
            interval: INTERVAL,
            timeout: TIMEOUT,
            calm: CALM,
            probe: Duration::from_millis(50),
        })
    });
}

// ---- the ABI ----------------------------------------------------------------------

fn encode(values: &[Value]) -> Vec<u8> {
    let mut out = Vec::new();
    for value in values {
        wire::encode_value(&mut out, value);
    }
    out
}
fn result(bytes: Vec<u8>) -> Result<Value, String> {
    let value = wire::decode_args(&bytes[1..]).unwrap().pop().unwrap();
    match (bytes[0], value) {
        (wire::OK, value) => Ok(value),
        (wire::ERROR, Value::Str(code)) => Err(code),
        other => panic!("unexpected result {other:?}"),
    }
}
fn open(url: &str, method: &str, kind: u32, timeout_ms: u32) -> u32 {
    let args = encode(&[
        Value::Str(url.into()),
        Value::Str(method.into()),
        Value::Bytes(vec![]),
        Value::None,
        Value::U32(timeout_ms),
        Value::U32(kind),
        Value::U32(4 * 1024 * 1024),
        Value::U32(64 * 1024 * 1024),
    ]);
    match result(zcashjs_bindings_native::call(0, "grpc_open", &args)) {
        Ok(Value::U32(id)) => id,
        other => panic!("open returned {other:?}"),
    }
}
/// Starts a `grpc_next`; its ticket.
fn start_next(id: u32) -> u64 {
    zcashjs_bindings_native::start(0, "grpc_next", &encode(&[Value::U32(id)]))
}
fn pending(ticket: u64) -> bool {
    zcashjs_bindings_native::poll(ticket) == vec![wire::PENDING]
}
fn wait(ticket: u64) -> Result<Value, String> {
    let buffer = zcashjs_bindings_native::ffi::zb_call_wait(ticket);
    let bytes = unsafe { std::slice::from_raw_parts(buffer.ptr, buffer.len) }.to_vec();
    unsafe { zcashjs_bindings_native::ffi::zb_buffer_free(buffer) };
    result(bytes)
}
/// A unary GetLatestBlock with a long deadline: Ok on the server's answer.
fn unary(url: &str) -> Result<(), String> {
    let id = open(url, "GetLatestBlock", UNARY, 60_000);
    match wait(start_next(id))? {
        Value::Bytes(batch) => assert_eq!(batch, [1, 0, 0, 0, 7]),
        other => panic!("unary returned {other:?}"),
    }
    assert_eq!(wait(start_next(id))?, Value::None);
    Ok(())
}

const UNARY: u32 = 0;
const UNTIL_OPEN: u32 = 2;

// ---- the server and the proxy -----------------------------------------------------

/// An HTTP/2 server (which answers PINGs): GetLatestBlock answers one message, 7; the
/// mempool stream opens and then stays silent. With `calm`, the server instead opens
/// the mempool stream and closes the connection with GOAWAY ENHANCE_YOUR_CALM, as
/// grpc-go does for too many PINGs.
fn server(calm: bool) -> std::net::SocketAddr {
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            sender.send(listener.local_addr().unwrap()).unwrap();
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                tokio::spawn(async move {
                    let Ok(mut connection) = h2::server::handshake(socket).await else {
                        return;
                    };
                    while let Some(Ok((request, mut respond))) = connection.accept().await {
                        let response = http::Response::builder()
                            .status(200)
                            .header("content-type", "application/grpc")
                            .body(())
                            .unwrap();
                        let mut send = respond.send_response(response, false).unwrap();
                        if request.uri().path().ends_with("/GetMempoolStream") {
                            if calm {
                                tokio::time::sleep(Duration::from_millis(100)).await;
                                connection.abrupt_shutdown(h2::Reason::ENHANCE_YOUR_CALM);
                            }
                            // Silent: hold the stream open.
                            tokio::spawn(async move {
                                let _send = send;
                                std::future::pending::<()>().await;
                            });
                            continue;
                        }
                        send.send_data(Bytes::from_static(&[0, 0, 0, 0, 1, 7]), false)
                            .unwrap();
                        let mut trailers = http::HeaderMap::new();
                        trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                        send.send_trailers(trailers).unwrap();
                    }
                    // Drive the connection to the end (the GOAWAY, for `calm`).
                    let _ = std::future::poll_fn(|cx| connection.poll_closed(cx)).await;
                });
            }
        });
    });
    receiver.recv().unwrap()
}

/// A TCP proxy to `upstream` whose `freeze` stops forwarding on every connection it has
/// accepted so far, without closing them; connections accepted later forward normally.
struct Proxy {
    url: String,
    accepted: Arc<AtomicUsize>,
    live: Arc<Mutex<Vec<Arc<AtomicBool>>>>,
}

impl Proxy {
    fn new(upstream: std::net::SocketAddr) -> Self {
        let accepted = Arc::new(AtomicUsize::new(0));
        let live: Arc<Mutex<Vec<Arc<AtomicBool>>>> = Arc::default();
        let (sender, receiver) = std::sync::mpsc::channel();
        let (count, connections) = (accepted.clone(), live.clone());
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                sender.send(listener.local_addr().unwrap()).unwrap();
                loop {
                    let (client, _) = listener.accept().await.unwrap();
                    let server = tokio::net::TcpStream::connect(upstream).await.unwrap();
                    let frozen = Arc::new(AtomicBool::new(false));
                    connections.lock().unwrap().push(frozen.clone());
                    count.fetch_add(1, Ordering::SeqCst);
                    let (client_read, client_write) = client.into_split();
                    let (server_read, server_write) = server.into_split();
                    tokio::spawn(pump(client_read, server_write, frozen.clone()));
                    tokio::spawn(pump(server_read, client_write, frozen));
                }
            });
        });
        Self {
            url: format!("http://{}", receiver.recv().unwrap()),
            accepted,
            live,
        }
    }
    fn freeze(&self) {
        for frozen in self.live.lock().unwrap().iter() {
            frozen.store(true, Ordering::SeqCst);
        }
    }
    fn accepted(&self) -> usize {
        self.accepted.load(Ordering::SeqCst)
    }
}

/// Copies bytes one way; once frozen, swallows what arrives and keeps both sockets open.
async fn pump(
    mut from: tokio::net::tcp::OwnedReadHalf,
    mut to: tokio::net::tcp::OwnedWriteHalf,
    frozen: Arc<AtomicBool>,
) {
    let mut buffer = vec![0; 16 * 1024];
    loop {
        let n = match from.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        if frozen.load(Ordering::SeqCst) {
            std::future::pending::<()>().await;
        }
        if to.write_all(&buffer[..n]).await.is_err() {
            break;
        }
    }
    let _ = to.shutdown().await;
}

// ---- tests ------------------------------------------------------------------------

#[test]
fn a_silent_stream_fails_when_its_connection_stops_answering_and_a_new_call_reconnects() {
    setup();
    let proxy = Proxy::new(server(false));
    let id = open(&proxy.url, "GetMempoolStream", UNTIL_OPEN, 2000);
    let ticket = start_next(id);
    std::thread::sleep(Duration::from_millis(100));
    assert!(pending(ticket));
    proxy.freeze();
    let frozen = Instant::now();
    // Before: the open stream had no deadline left and hung forever.
    assert_eq!(wait(ticket), Err("STATUS_14:CONNECTION_LOST".into()));
    let elapsed = frozen.elapsed();
    assert!(elapsed < INTERVAL + TIMEOUT + SLACK, "{elapsed:?}");
    assert!(elapsed >= TIMEOUT, "{elapsed:?}");
    // The dead connection left the pool: the next call opens a new one.
    assert_eq!(proxy.accepted(), 1);
    unary(&proxy.url).unwrap();
    assert_eq!(proxy.accepted(), 2);
}

#[test]
fn a_silent_stream_on_a_live_connection_stays_open_and_pings_thin_out() {
    setup();
    let proxy = Proxy::new(server(false));
    let id = open(&proxy.url, "GetMempoolStream", UNTIL_OPEN, 2000);
    let ticket = start_next(id);
    // Many keepalive intervals: the server answers every PING, so the stream stays.
    std::thread::sleep(INTERVAL * 6);
    assert!(pending(ticket));
    // Three PINGs since the server last sent a frame spend the budget grpc-go allows:
    // the next waits CALM after the last, so a connection that dies now is found then.
    proxy.freeze();
    let frozen = Instant::now();
    assert_eq!(wait(ticket), Err("STATUS_14:CONNECTION_LOST".into()));
    let elapsed = frozen.elapsed();
    assert!(elapsed > CALM - INTERVAL * 6, "{elapsed:?}");
    assert!(elapsed < CALM + TIMEOUT + SLACK, "{elapsed:?}");
    unary(&proxy.url).unwrap();
}

#[test]
fn a_call_on_a_dead_connection_fails_in_the_keepalive_timeout_not_its_deadline() {
    setup();
    let proxy = Proxy::new(server(false));
    unary(&proxy.url).unwrap();
    std::thread::sleep(Duration::from_millis(100));
    proxy.freeze();
    // The call reuses the pooled connection, whose probe PING goes unanswered: it fails
    // retryably within the keepalive timeout, though its deadline is a minute.
    let started = Instant::now();
    assert_eq!(unary(&proxy.url), Err("STATUS_14:CONNECTION_LOST".into()));
    let elapsed = started.elapsed();
    assert!(elapsed < TIMEOUT + SLACK, "{elapsed:?}");
    unary(&proxy.url).unwrap();
    assert_eq!(proxy.accepted(), 2);
}

#[test]
fn an_idle_connection_is_pinged_and_retired_when_its_server_stops_answering() {
    setup();
    let proxy = Proxy::new(server(false));
    unary(&proxy.url).unwrap();
    proxy.freeze();
    std::thread::sleep(INTERVAL + TIMEOUT + SLACK);
    // Retired already: the next call opens a new connection and is answered at once.
    let started = Instant::now();
    unary(&proxy.url).unwrap();
    assert!(started.elapsed() < Duration::from_millis(250));
    assert_eq!(proxy.accepted(), 2);
}

#[test]
fn a_goaway_for_too_many_pings_is_retryable() {
    setup();
    let url = format!("http://{}", server(true));
    let id = open(&url, "GetMempoolStream", UNTIL_OPEN, 2000);
    // UNAVAILABLE (retryable), not RESOURCE_EXHAUSTED.
    assert_eq!(
        wait(start_next(id)),
        Err("STATUS_14:CONNECTION_LOST".into())
    );
}
