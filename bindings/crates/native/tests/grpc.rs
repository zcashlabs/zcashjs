//! Native gRPC transport (#217) through the call ABI, as React Native drives it: a local
//! tonic server for unary and streaming calls, statuses, timeouts and cancellation, and a
//! raw HTTP/2 server for responses tonic would never send.
use bytes::{Buf, BufMut, Bytes};
use std::convert::Infallible;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio_stream::{Stream, StreamExt};
use tonic::codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder};
use tonic::{Code, Status};
use zcashjs_bindings_native::wire::{self, Value};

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

/// `zb_call_wait` on a ticket.
fn wait(ticket: u64) -> Vec<u8> {
    let buffer = zcashjs_bindings_native::ffi::zb_call_wait(ticket);
    let bytes = unsafe { std::slice::from_raw_parts(buffer.ptr, buffer.len) }.to_vec();
    unsafe { zcashjs_bindings_native::ffi::zb_buffer_free(buffer) };
    bytes
}

const UNARY: u32 = 0;
const STREAM: u32 = 1;
const UNTIL_OPEN: u32 = 2;

fn open_with(
    url: &str,
    method: &str,
    request: &[u8],
    kind: u32,
    timeout_ms: u32,
    headers: Value,
) -> Result<u32, String> {
    let args = encode(&[
        Value::Str(url.into()),
        Value::Str(method.into()),
        Value::Bytes(request.to_vec()),
        headers,
        Value::U32(timeout_ms),
        Value::U32(kind),
        Value::U32(4 * 1024 * 1024),
        Value::U32(64 * 1024 * 1024),
    ]);
    match result(zcashjs_bindings_native::call(0, "grpc_open", &args))? {
        Value::U32(id) => Ok(id),
        other => panic!("open returned {other:?}"),
    }
}
fn open(url: &str, method: &str, request: &[u8], kind: u32, timeout_ms: u32) -> u32 {
    open_with(url, method, request, kind, timeout_ms, Value::None).unwrap()
}
/// A call started as JSI `start` does (#284): the gRPC thread hands the result to a
/// completion callback.
fn complete(name: &str, args: &[u8]) -> Vec<u8> {
    unsafe extern "C" fn done(
        context: *mut std::ffi::c_void,
        buffer: zcashjs_bindings_native::ffi::ZbBuffer,
    ) {
        let sender = unsafe { Box::from_raw(context as *mut std::sync::mpsc::Sender<Vec<u8>>) };
        let bytes = unsafe { std::slice::from_raw_parts(buffer.ptr, buffer.len) }.to_vec();
        unsafe { zcashjs_bindings_native::ffi::zb_buffer_free(buffer) };
        sender.send(bytes).unwrap();
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let context = Box::into_raw(Box::new(tx));
    unsafe {
        zcashjs_bindings_native::ffi::zb_call_start_cb(
            0,
            name.as_ptr(),
            name.len(),
            args.as_ptr(),
            args.len(),
            Some(done),
            context.cast(),
        )
    };
    rx.recv().expect("completion")
}

/// One `grpc_next`, started like JSI `start` does: Some(messages), None at the end.
fn next(id: u32) -> Result<Option<Vec<Vec<u8>>>, String> {
    match result(complete("grpc_next", &encode(&[Value::U32(id)])))? {
        Value::None => Ok(None),
        Value::Bytes(batch) => {
            let mut messages = Vec::new();
            let mut rest = &batch[..];
            while !rest.is_empty() {
                let length = u32::from_le_bytes(rest[..4].try_into().unwrap()) as usize;
                messages.push(rest[4..4 + length].to_vec());
                rest = &rest[4 + length..];
            }
            assert!(!messages.is_empty());
            Ok(Some(messages))
        }
        other => panic!("next returned {other:?}"),
    }
}
fn cancel(id: u32) {
    result(zcashjs_bindings_native::call(
        0,
        "grpc_cancel",
        &encode(&[Value::U32(id)]),
    ))
    .unwrap();
}
fn collect(id: u32) -> Result<Vec<Vec<u8>>, String> {
    let mut all = Vec::new();
    while let Some(messages) = next(id)? {
        all.extend(messages);
    }
    Ok(all)
}
fn unary(url: &str, method: &str, request: &[u8]) -> Result<Vec<Vec<u8>>, String> {
    collect(open(url, method, request, UNARY, 5000))
}

// ---- the tonic server -------------------------------------------------------------

#[derive(Clone, Default)]
struct Raw;
impl Codec for Raw {
    type Encode = Vec<u8>;
    type Decode = Vec<u8>;
    type Encoder = Raw;
    type Decoder = Raw;
    fn encoder(&mut self) -> Raw {
        Raw
    }
    fn decoder(&mut self) -> Raw {
        Raw
    }
}
impl Encoder for Raw {
    type Item = Vec<u8>;
    type Error = Status;
    fn encode(&mut self, item: Vec<u8>, dst: &mut EncodeBuf<'_>) -> Result<(), Status> {
        dst.put_slice(&item);
        Ok(())
    }
}
impl Decoder for Raw {
    type Item = Vec<u8>;
    type Error = Status;
    fn decode(&mut self, src: &mut DecodeBuf<'_>) -> Result<Option<Vec<u8>>, Status> {
        let mut out = vec![0; src.remaining()];
        src.copy_to_slice(&mut out);
        Ok(Some(out))
    }
}

/// Streams that ended because the client went away (the server's response was dropped).
static DROPPED: AtomicUsize = AtomicUsize::new(0);
struct Watch;
impl Drop for Watch {
    fn drop(&mut self) {
        DROPPED.fetch_add(1, Ordering::SeqCst);
    }
}

type Messages = Pin<Box<dyn Stream<Item = Result<Vec<u8>, Status>> + Send>>;
type Reply = Pin<Box<dyn Future<Output = Result<tonic::Response<Messages>, Status>> + Send>>;

/// Server streams by method; the request's first byte selects a variant.
fn streaming(method: &str, request: Vec<u8>) -> Reply {
    let method = method.to_owned();
    Box::pin(async move {
        let messages: Messages = match method.as_str() {
            // `count` messages of `[index; 3]`.
            "GetBlockRange" => {
                let count = request.first().copied().unwrap_or(0);
                Box::pin(tokio_stream::iter((0..count).map(|i| Ok(vec![i; 3]))))
            }
            // Two messages, then UNAVAILABLE.
            "GetTaddressTransactions" => Box::pin(tokio_stream::iter([
                Ok(vec![1]),
                Ok(vec![2]),
                Err(Status::unavailable("private-secret")),
            ])),
            // Opens, then a message every 20 ms until the client goes away.
            "GetSubtreeRoots" => {
                let watch = Watch;
                Box::pin(
                    tokio_stream::StreamExt::throttle(
                        tokio_stream::iter((0u32..).map(|i| Ok(i.to_le_bytes().to_vec()))),
                        Duration::from_millis(20),
                    )
                    .map(move |item| {
                        let _ = &watch;
                        item
                    }),
                )
            }
            // Opens, then stays silent (as the mempool stream does until a block).
            _ => {
                let watch = Watch;
                Box::pin(
                    tokio_stream::pending::<Result<Vec<u8>, Status>>().map(move |item| {
                        let _ = &watch;
                        item
                    }),
                )
            }
        };
        Ok(tonic::Response::new(messages))
    })
}

fn tonic_server() -> &'static str {
    static URL: OnceLock<String> = OnceLock::new();
    URL.get_or_init(|| {
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                sender.send(listener.local_addr().unwrap()).unwrap();
                let service =
                    tower::service_fn(|request: http::Request<tonic::body::Body>| async move {
                        let path = request.uri().path().to_owned();
                        let method = path.rsplit('/').next().unwrap().to_owned();
                        assert!(path.starts_with("/cash.z.wallet.sdk.rpc.CompactTxStreamer/"));
                        let mut grpc = tonic::server::Grpc::new(Raw);
                        let response = match method.as_str() {
                            "GetBlockRange"
                            | "GetTaddressTransactions"
                            | "GetSubtreeRoots"
                            | "GetMempoolStream" => {
                                let service =
                                    tower::service_fn(move |request: tonic::Request<Vec<u8>>| {
                                        streaming(&method, request.into_inner())
                                    });
                                grpc.server_streaming(service, request).await
                            }
                            _ => {
                                let service =
                                    tower::service_fn(move |request: tonic::Request<Vec<u8>>| {
                                        let method = method.clone();
                                        async move {
                                            let key = request
                                                .metadata()
                                                .get("x-api-key")
                                                .map(|v| v.as_bytes().to_vec());
                                            let body = request.into_inner();
                                            match method.as_str() {
                                                // Echo, or the gRPC status in the first byte.
                                                "GetLatestBlock" => match body.first() {
                                                    Some(&code) if code != 0 => Err(Status::new(
                                                        Code::from(code as i32),
                                                        "private-secret",
                                                    )),
                                                    _ => Ok(tonic::Response::new(body)),
                                                },
                                                // Never answers.
                                                "GetTreeState" => {
                                                    let _watch = Watch;
                                                    std::future::pending::<()>().await;
                                                    unreachable!()
                                                }
                                                // The metadata it received.
                                                "GetLightdInfo" => Ok(tonic::Response::new(
                                                    key.unwrap_or_default(),
                                                )),
                                                _ => Ok(tonic::Response::new(body)),
                                            }
                                        }
                                    });
                                grpc.unary(service, request).await
                            }
                        };
                        Ok::<_, Infallible>(response)
                    });
                tonic::transport::Server::builder()
                    .serve_with_incoming(
                        service,
                        tokio_stream::wrappers::TcpListenerStream::new(listener),
                    )
                    .await
                    .unwrap();
            });
        });
        let address: SocketAddr = receiver.recv().unwrap();
        format!("http://{address}")
    })
}

// ---- a raw HTTP/2 server ----------------------------------------------------------

/// Answers every request with these headers, DATA chunks and trailers.
fn raw_server(
    status: u16,
    headers: &'static [(&'static str, &'static str)],
    chunks: Vec<Vec<u8>>,
    trailers: Option<&'static [(&'static str, &'static str)]>,
) -> String {
    let (sender, receiver) = std::sync::mpsc::channel();
    let chunks = Arc::new(chunks);
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            sender.send(listener.local_addr().unwrap()).unwrap();
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                let chunks = chunks.clone();
                tokio::spawn(async move {
                    let mut connection = h2::server::handshake(socket).await.unwrap();
                    while let Some(Ok((_request, mut respond))) = connection.accept().await {
                        let mut response = http::Response::builder().status(status);
                        for (name, value) in headers {
                            response = response.header(*name, *value);
                        }
                        let last = chunks.is_empty() && trailers.is_none();
                        let mut send = respond
                            .send_response(response.body(()).unwrap(), last)
                            .unwrap();
                        for (i, chunk) in chunks.iter().enumerate() {
                            let end = i + 1 == chunks.len() && trailers.is_none();
                            send.send_data(Bytes::from(chunk.clone()), end).unwrap();
                        }
                        if let Some(trailers) = trailers {
                            let mut map = http::HeaderMap::new();
                            for (name, value) in trailers {
                                map.insert(*name, http::HeaderValue::from_static(value));
                            }
                            send.send_trailers(map).unwrap();
                        }
                    }
                });
            }
        });
    });
    format!("http://{}", receiver.recv().unwrap())
}

fn framed(message: &[u8]) -> Vec<u8> {
    let mut out = vec![0];
    out.extend_from_slice(&(message.len() as u32).to_be_bytes());
    out.extend_from_slice(message);
    out
}

fn wait_for(condition: impl Fn() -> bool) {
    let start = Instant::now();
    while !condition() {
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "condition not reached"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

// ---- tests ------------------------------------------------------------------------

#[test]
fn identity_advertises_native_grpc() {
    let identity = zcashjs_bindings_native::identity();
    assert!(identity.contains(r#""grpc":true"#), "{identity}");
}

#[test]
fn unary_calls_carry_exact_bytes_and_metadata() {
    let url = tonic_server();
    assert_eq!(
        unary(url, "SendTransaction", &[8, 7, 6]),
        Ok(vec![vec![8, 7, 6]])
    );
    assert_eq!(unary(url, "GetLatestBlock", &[]), Ok(vec![vec![]]));
    let large = vec![0x5a; 3 * 1024 * 1024];
    assert_eq!(unary(url, "SendTransaction", &large), Ok(vec![large]));
    let headers = Value::Str(r#"{"x-api-key":"k-123"}"#.into());
    let id = open_with(url, "GetLightdInfo", &[], UNARY, 5000, headers).unwrap();
    assert_eq!(collect(id), Ok(vec![b"k-123".to_vec()]));
    // Calls share one connection; concurrent ones too.
    let threads: Vec<_> = (0..8u8)
        .map(|i| std::thread::spawn(move || unary(tonic_server(), "GetTransaction", &[0, i])))
        .collect();
    for (i, thread) in threads.into_iter().enumerate() {
        assert_eq!(thread.join().unwrap(), Ok(vec![vec![0, i as u8]]));
    }
}

#[test]
fn server_statuses_reach_javascript_as_status_codes() {
    let url = tonic_server();
    for code in 1..=16u8 {
        assert_eq!(
            unary(url, "GetLatestBlock", &[code]),
            Err(format!("STATUS_{code}"))
        );
    }
}

#[test]
fn streams_deliver_every_message_in_order_and_end() {
    let url = tonic_server();
    let id = open(url, "GetBlockRange", &[200], STREAM, 5000);
    let messages = collect(id).unwrap();
    assert_eq!(messages, (0..200u8).map(|i| vec![i; 3]).collect::<Vec<_>>());
    assert_eq!(
        collect(open(url, "GetBlockRange", &[0], STREAM, 5000)),
        Ok(vec![])
    );
    // A status after messages: the messages, then the error.
    let id = open(url, "GetTaddressTransactions", &[], STREAM, 5000);
    let mut seen = Vec::new();
    let error = loop {
        match next(id) {
            Ok(Some(messages)) => seen.extend(messages),
            Ok(None) => panic!("stream ended without its status"),
            Err(code) => break code,
        }
    };
    assert_eq!(
        (seen, error.as_str()),
        (vec![vec![1], vec![2]], "STATUS_14")
    );
    // A finished call is released.
    assert_eq!(next(id), Err("CLOSED".into()));
}

#[test]
fn cancellation_resets_the_stream_and_wakes_a_pending_next() {
    let url = tonic_server();
    let before = DROPPED.load(Ordering::SeqCst);
    let id = open(url, "GetSubtreeRoots", &[], STREAM, 5000);
    assert!(next(id).unwrap().is_some());
    cancel(id);
    assert_eq!(next(id), Err("CLOSED".into()));
    wait_for(|| DROPPED.load(Ordering::SeqCst) > before);

    // A next waiting on a silent stream resolves ABORTED when the call is cancelled.
    let before = DROPPED.load(Ordering::SeqCst);
    let id = open(url, "GetMempoolStream", &[], UNTIL_OPEN, 5000);
    let ticket = zcashjs_bindings_native::start(0, "grpc_next", &encode(&[Value::U32(id)]));
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(zcashjs_bindings_native::poll(ticket), vec![wire::PENDING]);
    cancel(id);
    let pending = wait(ticket);
    assert_eq!(result(pending), Err("ABORTED".into()));
    wait_for(|| DROPPED.load(Ordering::SeqCst) > before);
    cancel(id); // idempotent
}

#[test]
fn timeouts_follow_the_javascript_transports() {
    let url = tonic_server();
    // Unary: one deadline; the server sees the call go away.
    let before = DROPPED.load(Ordering::SeqCst);
    let start = Instant::now();
    assert_eq!(
        collect(open(url, "GetTreeState", &[], UNARY, 200)),
        Err("TIMEOUT".into())
    );
    assert!(start.elapsed() < Duration::from_secs(3));
    wait_for(|| DROPPED.load(Ordering::SeqCst) > before);
    // Streams time each wait for the server, not the consumer's time between pulls.
    let id = open(url, "GetSubtreeRoots", &[], STREAM, 300);
    assert!(next(id).unwrap().is_some());
    std::thread::sleep(Duration::from_millis(600));
    assert!(next(id).unwrap().is_some());
    cancel(id);
    let id = open(url, "GetMempoolStream", &[], STREAM, 200);
    assert_eq!(next(id), Err("TIMEOUT".into()));
    assert_eq!(next(id), Err("CLOSED".into()));
    // The mempool stream is timed only until it opens.
    let id = open(url, "GetMempoolStream", &[], UNTIL_OPEN, 200);
    let ticket = zcashjs_bindings_native::start(0, "grpc_next", &encode(&[Value::U32(id)]));
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(zcashjs_bindings_native::poll(ticket), vec![wire::PENDING]);
    cancel(id);
    assert_eq!(result(wait(ticket)), Err("ABORTED".into()));
}

#[test]
fn responses_from_other_servers_map_to_specific_errors() {
    // A gRPC-Web endpoint.
    let url = raw_server(
        200,
        &[("content-type", "application/grpc-web-text+proto")],
        vec![],
        None,
    );
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("GRPC_WEB_ENDPOINT".into())
    );
    // Not gRPC at all, and HTTP status mapping, each with its cause (#431).
    let url = raw_server(
        200,
        &[("content-type", "text/html")],
        vec![b"<html>".to_vec()],
        None,
    );
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("PROTOCOL_MISMATCH:NOT_GRPC".into())
    );
    let url = raw_server(404, &[("content-type", "text/html")], vec![], None);
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("STATUS_12:HTTP_STATUS".into())
    );
    let url = raw_server(503, &[], vec![], None);
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("STATUS_14:HTTP_STATUS".into())
    );
    let url = raw_server(405, &[], vec![], None);
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("STATUS_2:HTTP_STATUS".into())
    );
    // Missing trailers, a truncated message, compression, and an oversized message.
    let grpc: &[(&str, &str)] = &[("content-type", "application/grpc")];
    let ok: &[(&str, &str)] = &[("grpc-status", "0")];
    let url = raw_server(200, grpc, vec![framed(&[1, 2])], None);
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("PROTOCOL_MISMATCH".into())
    );
    let url = raw_server(200, grpc, vec![framed(&[1, 2])[..5].to_vec()], Some(ok));
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("PROTOCOL_MISMATCH".into())
    );
    let mut compressed = framed(&[1]);
    compressed[0] = 1;
    let url = raw_server(200, grpc, vec![compressed], Some(ok));
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("PROTOCOL_MISMATCH".into())
    );
    let url = raw_server(200, grpc, vec![vec![0, 0x7f, 0, 0, 0]], Some(ok));
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("RESOURCE_LIMIT".into())
    );
    // Messages split across DATA frames and several in one frame.
    let mut joined = framed(&[3]);
    joined.extend(framed(&[4, 5]));
    let split = framed(&[1, 2]);
    let url = raw_server(
        200,
        grpc,
        vec![split[..3].to_vec(), split[3..].to_vec(), joined],
        Some(ok),
    );
    let id = open(&url, "GetBlockRange", &[], STREAM, 5000);
    assert_eq!(collect(id), Ok(vec![vec![1, 2], vec![3], vec![4, 5]]));
    // A refused connection is UNAVAILABLE, which the SDK retries for reads.
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", closed.local_addr().unwrap());
    drop(closed);
    assert_eq!(
        unary(&url, "GetLightdInfo", &[]),
        Err("STATUS_14:CONNECT_FAILED".into())
    );
}

/// Answers whatever arrives with an HTTP/1.1 error and closes, as a web server does.
fn http1_server() -> std::net::SocketAddr {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { return };
            let mut buffer = [0; 1024];
            let _ = socket.read(&mut buffer);
            let _ = socket.write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        }
    });
    address
}

#[test]
fn connection_failures_name_their_cause() {
    // #431: a typo, a server that is not gRPC, and an outage are told apart.
    assert_eq!(
        unary("http://nonexistent.invalid:9067", "GetLightdInfo", &[]),
        Err("STATUS_14:DNS_FAILED".into())
    );
    let web = http1_server();
    // Plaintext to a server that does not speak HTTP/2 (such as a TLS port).
    assert_eq!(
        unary(&format!("http://{web}"), "GetLightdInfo", &[]),
        Err("PROTOCOL_MISMATCH:NOT_GRPC".into())
    );
    // TLS to a server that does not speak it (a plaintext port).
    let tls = unary(
        &format!("https://localhost:{}", web.port()),
        "GetLightdInfo",
        &[],
    );
    assert!(
        tls.as_ref()
            .is_err_and(|error| error.ends_with(":TLS_FAILED")),
        "{tls:?}"
    );
}

#[test]
fn open_refuses_invalid_input() {
    let url = tonic_server();
    let refuse = |url: &str, method: &str, kind: u32, timeout: u32, headers: Value| {
        open_with(url, method, &[], kind, timeout, headers).unwrap_err()
    };
    assert_eq!(
        refuse(url, "GetBlockRange", UNARY, 1000, Value::None),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        refuse(url, "GetLightdInfo", STREAM, 1000, Value::None),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        refuse(url, "Unknown", UNARY, 1000, Value::None),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        refuse(url, "GetLightdInfo", UNARY, 0, Value::None),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        refuse(url, "GetLightdInfo", 3, 1000, Value::None),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        refuse("https://a@b.c", "GetLightdInfo", UNARY, 1000, Value::None),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        refuse(
            url,
            "GetLightdInfo",
            UNARY,
            1000,
            Value::Str(r#"{"te":"x"}"#.into())
        ),
        "INVALID_ARGUMENT"
    );
    let args = encode(&[
        Value::Str(url.into()),
        Value::Str("SendTransaction".into()),
        Value::Bytes(vec![0; 5]),
        Value::None,
        Value::U32(1000),
        Value::U32(UNARY),
        Value::U32(4),
        Value::U32(4),
    ]);
    assert_eq!(
        result(zcashjs_bindings_native::call(0, "grpc_open", &args)),
        Err("RESOURCE_LIMIT".into())
    );
    assert_eq!(next(0), Err("CLOSED".into()));
}

/// Live, read-only: `ZAKURA_GRPC_LIVE=https://testnet.zec.rocks:443 cargo test -p
/// zcashjs-bindings-native --test grpc live -- --ignored --nocapture`.
#[test]
#[ignore = "needs the network and ZAKURA_GRPC_LIVE"]
fn live_lightwalletd() {
    let url = std::env::var("ZAKURA_GRPC_LIVE").expect("ZAKURA_GRPC_LIVE");
    let info = unary(&url, "GetLightdInfo", &[]).unwrap();
    let block = unary(&url, "GetLatestBlock", &[]).unwrap();
    println!(
        "GetLightdInfo: {} bytes; GetLatestBlock: {} bytes",
        info[0].len(),
        block[0].len()
    );
    assert!(!info[0].is_empty() && !block[0].is_empty());
}
