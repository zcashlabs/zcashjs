//! Native HTTP/2 gRPC to lightwalletd (#217).
//!
//! React Native reaches standard lightwalletd servers (`application/grpc` over HTTP/2)
//! through this module instead of gRPC-Web. Only the wire moves to Rust: zcash.js still
//! encodes and decodes the protobuf messages, and this module carries their bytes. It is
//! a byte transport over the existing call ABI (stateless, runtime 0):
//!
//! - `grpc_open(url, method, request, headers, timeoutMs, kind, messageBytes, totalBytes)`
//!   starts a call and returns its id (u32). `headers` is a JSON object of extra request
//!   metadata, or none. `kind` sets the timing: 0 unary (one deadline for the whole call),
//!   1 stream (each wait for the server's next message), 2 stream timed only until the
//!   response opens (the mempool stream, silent until the next block by design).
//! - `grpc_next(id)` (asynchronous: the ticket completes later) takes the messages that
//!   have arrived: bytes of `[u32 LE length][message]...`, at least one message; none at
//!   the end of a successful call; or an error code.
//! - `grpc_cancel(id)` stops the call (RST_STREAM) and releases it; a pending
//!   `grpc_next` resolves with ABORTED. Unknown ids are ignored.
//!
//! Error codes: `STATUS_<n>` for a non-OK gRPC status (from the server, or the HTTP
//! mapping of the gRPC specification; connection failures are `STATUS_14`, UNAVAILABLE),
//! `TIMEOUT`, `ABORTED`, `RESOURCE_LIMIT`, `PROTOCOL_MISMATCH`, `GRPC_WEB_ENDPOINT` (the
//! server answered with gRPC-Web), `TRANSPORT_ERROR` (TLS failure) and `INVALID_ARGUMENT`.
//!
//! TLS uses rustls with Mozilla's root certificates (webpki-roots) compiled in, the same
//! set on every device, rather than the platform trust store: Android's platform verifier
//! needs JNI initialization from the app, which a library loaded through JSI cannot do.
//! A server behind a private CA can be reached through gRPC-Web with a custom `fetch`.
//!
//! All calls run on one Tokio thread (`zakura-grpc`) and share one HTTP/2 connection per
//! origin, closed after 30 s unused or on a connection failure.
use crate::wire::{self, Args, Value};
use bytes::Bytes;
use h2::client::SendRequest;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Uri};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::{Instant, timeout, timeout_at};
use tokio_rustls::rustls;

const SERVICE: &str = "/cash.z.wallet.sdk.rpc.CompactTxStreamer/";
const UNARY: &[&str] = &[
    "GetLatestBlock",
    "GetLightdInfo",
    "GetTransaction",
    "GetAddressUtxos",
    "GetTaddressBalance",
    "GetTreeState",
    "SendTransaction",
];
const STREAM: &[&str] = &[
    "GetSubtreeRoots",
    "GetBlockRange",
    "GetTaddressTransactions",
    "GetMempoolStream",
];
const KIND_UNARY: u32 = 0;
const KIND_STREAM: u32 = 1;
const KIND_UNTIL_OPEN: u32 = 2;
const MAX_MESSAGE: u32 = 4 * 1024 * 1024;
const MAX_TOTAL: u32 = 64 * 1024 * 1024;
const MAX_MESSAGES: usize = 65536;
const MAX_CALLS: usize = 256;
const MAX_HEADER_BYTES: usize = 8192;
/// Received messages buffered ahead of the consumer before the call stops reading (and
/// HTTP/2 flow control holds the server back).
const BUFFERED: usize = 2 * 1024 * 1024;
/// Bytes handed to JavaScript by one `grpc_next`, so block streams cross the bridge in
/// batches rather than one message per call.
const BATCH: usize = 1024 * 1024;
const IDLE: Duration = Duration::from_secs(30);

const STATUS: [&str; 17] = [
    "STATUS_0",
    "STATUS_1",
    "STATUS_2",
    "STATUS_3",
    "STATUS_4",
    "STATUS_5",
    "STATUS_6",
    "STATUS_7",
    "STATUS_8",
    "STATUS_9",
    "STATUS_10",
    "STATUS_11",
    "STATUS_12",
    "STATUS_13",
    "STATUS_14",
    "STATUS_15",
    "STATUS_16",
];
const UNAVAILABLE: &str = STATUS[14];
const PROTOCOL: &str = "PROTOCOL_MISMATCH";
const LIMIT: &str = "RESOURCE_LIMIT";
type Outcome = Result<(), &'static str>;

// ---- calls ------------------------------------------------------------------------

struct State {
    queue: VecDeque<Vec<u8>>,
    queued: usize,
    end: Option<Outcome>,
    cancelled: bool,
    task: Option<tokio::task::AbortHandle>,
}

struct Call {
    /// The session that opened it (#350), whose close cancels it.
    session: u64,
    kind: u32,
    timeout: Duration,
    state: Mutex<State>,
    /// Wakes the consumer (`grpc_next`): a message, the end, or cancellation.
    ready: Notify,
    /// Wakes the receiving task when the consumer made room.
    room: Notify,
}

impl Call {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
    async fn push(&self, message: Vec<u8>) -> Outcome {
        loop {
            {
                let mut state = self.state();
                if state.cancelled {
                    return Err("ABORTED");
                }
                if state.queue.is_empty() || state.queued + message.len() <= BUFFERED {
                    state.queued += message.len();
                    state.queue.push_back(message);
                    drop(state);
                    self.ready.notify_one();
                    return Ok(());
                }
            }
            self.room.notified().await;
        }
    }
    fn finish(&self, outcome: Outcome) {
        let mut state = self.state();
        if state.end.is_none() {
            state.end = Some(outcome);
        }
        drop(state);
        self.ready.notify_one();
    }
}

static CALLS: Mutex<Option<HashMap<u32, Arc<Call>>>> = Mutex::new(None);
static NEXT_CALL: AtomicU32 = AtomicU32::new(1);

fn calls() -> std::sync::MutexGuard<'static, Option<HashMap<u32, Arc<Call>>>> {
    CALLS.lock().unwrap_or_else(|p| p.into_inner())
}
fn lookup(id: u32) -> Option<Arc<Call>> {
    calls().as_ref().and_then(|c| c.get(&id).cloned())
}

/// Live calls, for tests: every call is released by its end, `grpc_cancel` or a timeout.
pub fn live_calls() -> usize {
    calls().as_ref().map_or(0, HashMap::len)
}

fn cancel(id: u32) {
    let call = calls().as_mut().and_then(|c| c.remove(&id));
    if let Some(call) = call {
        let mut state = call.state();
        state.cancelled = true;
        // Dropping the task's h2 stream resets it (RST_STREAM CANCEL) on the server.
        if let Some(task) = state.task.take() {
            task.abort();
        }
        state.queue.clear();
        drop(state);
        call.ready.notify_one();
        call.room.notify_one();
    }
}

/// Cancels the calls `session` opened (#350). After a reload no JavaScript is left to
/// read or cancel them: a unary call would keep its response, and a stream would fill
/// its buffer and then hold its connection open forever.
pub fn release_session(session: u64) {
    let ids: Vec<u32> = calls()
        .as_ref()
        .map(|c| {
            c.iter()
                .filter(|(_, call)| call.session == session)
                .map(|(id, _)| *id)
                .collect()
        })
        .unwrap_or_default();
    ids.into_iter().for_each(cancel);
}

// ---- the runtime ------------------------------------------------------------------

fn runtime() -> Option<&'static tokio::runtime::Handle> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Handle>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_io()
                .enable_time()
                .build()
                .ok()?;
            let handle = runtime.handle().clone();
            std::thread::Builder::new()
                .name("zakura-grpc".into())
                .spawn(move || runtime.block_on(std::future::pending::<()>()))
                .ok()?;
            Some(handle)
        })
        .as_ref()
}

// ---- the call ABI -----------------------------------------------------------------

/// Synchronous entries (`grpc_open`, `grpc_cancel`); None for other names.
pub fn stateless(name: &str, args: &Args) -> Option<Vec<u8>> {
    let outcome = match name {
        "grpc_open" => open(args).map(Value::U32),
        #[cfg(test)]
        "__test_panic" => panic!("test panic"),
        "grpc_cancel" => args.check(1).and_then(|()| {
            cancel(args.u32(0)?);
            Ok(Value::None)
        }),
        _ => return None,
    };
    Some(match outcome {
        Ok(value) => wire::ok(value),
        Err(code) => wire::error(code),
    })
}

/// The names [`deferred`] takes.
pub const DEFERRED: &[&str] = &["grpc_next"];

/// Asynchronous entries (`grpc_next`): run on the gRPC thread and `finish` the ticket
/// there, so the calling (JavaScript) thread never blocks on the network. Returns
/// `finish` back for other names.
pub fn deferred<F: FnOnce(Vec<u8>) + Send + 'static>(
    name: &str,
    args: &Args,
    finish: F,
) -> Result<(), F> {
    #[cfg(test)]
    let finish = match tests::panic_hook(name, finish) {
        Ok(()) => return Ok(()),
        Err(finish) => finish,
    };
    if !DEFERRED.contains(&name) {
        return Err(finish);
    }
    let id = match args.check(1).and_then(|()| args.u32(0)) {
        Ok(id) => id,
        Err(code) => {
            finish(wire::error(code));
            return Ok(());
        }
    };
    let Some(call) = lookup(id) else {
        finish(wire::error("CLOSED"));
        return Ok(());
    };
    match runtime() {
        Some(runtime) => {
            runtime.spawn(async move { finish(next(id, call).await) });
        }
        None => finish(wire::error("RUNTIME_UNAVAILABLE")),
    }
    Ok(())
}

async fn next(id: u32, call: Arc<Call>) -> Vec<u8> {
    // Streams time each wait for the server, not the consumer's time between pulls.
    let deadline = (call.kind == KIND_STREAM).then(|| Instant::now() + call.timeout);
    loop {
        let ready = call.ready.notified();
        {
            let mut state = call.state();
            if state.cancelled {
                return wire::error("ABORTED");
            }
            if !state.queue.is_empty() {
                let mut batch = Vec::new();
                while let Some(message) = state.queue.front() {
                    if !batch.is_empty() && batch.len() + 4 + message.len() > BATCH {
                        break;
                    }
                    let message = state.queue.pop_front().unwrap();
                    state.queued -= message.len();
                    batch.extend_from_slice(&(message.len() as u32).to_le_bytes());
                    batch.extend_from_slice(&message);
                }
                drop(state);
                call.room.notify_one();
                // Chain data, not a secret: skip `ok`'s wipe of up to a megabyte.
                return wire::encode_result(wire::OK, &Value::Bytes(batch));
            }
            if let Some(end) = state.end {
                drop(state);
                calls().as_mut().map(|c| c.remove(&id));
                return match end {
                    Ok(()) => wire::ok(Value::None),
                    Err(code) => wire::error(code),
                };
            }
        }
        match deadline {
            Some(deadline) => {
                if timeout_at(deadline, ready).await.is_err() {
                    cancel(id);
                    return wire::error("TIMEOUT");
                }
            }
            None => ready.await,
        }
    }
}

struct Target {
    origin: Origin,
    path: String,
    request: Vec<u8>,
    headers: HeaderMap,
    limits: Limits,
}

#[derive(Clone, Copy)]
struct Limits {
    message: usize,
    total: usize,
}

fn open(args: &Args) -> Result<u32, String> {
    let invalid = || "INVALID_ARGUMENT".to_string();
    args.check(8)?;
    let origin = Origin::parse(args.str(0)?).ok_or_else(invalid)?;
    let method = args.str(1)?;
    let kind = args.u32(5)?;
    let valid = match kind {
        KIND_UNARY => UNARY.contains(&method),
        KIND_STREAM | KIND_UNTIL_OPEN => STREAM.contains(&method),
        _ => false,
    };
    let timeout_ms = args.u32(4)?;
    let (message, total) = (args.u32(6)?, args.u32(7)?);
    if !valid
        || !(1..=i32::MAX as u32).contains(&timeout_ms)
        || !(1..=MAX_MESSAGE).contains(&message)
        || !(1..=MAX_TOTAL).contains(&total)
    {
        return Err(invalid());
    }
    let request = args.bytes(2)?;
    if request.len() > message as usize {
        return Err(LIMIT.into());
    }
    let headers = match args.0.get(3) {
        Some(Value::None) => HeaderMap::new(),
        Some(Value::Str(json)) => metadata(json).ok_or_else(invalid)?,
        _ => return Err(invalid()),
    };
    let target = Target {
        origin,
        path: format!("{SERVICE}{method}"),
        request: request.to_vec(),
        headers,
        limits: Limits {
            message: message as usize,
            total: total as usize,
        },
    };
    let runtime = runtime().ok_or("RUNTIME_UNAVAILABLE")?;
    let session = crate::session::current();
    let call = Arc::new(Call {
        session,
        kind,
        timeout: Duration::from_millis(timeout_ms.into()),
        state: Mutex::new(State {
            queue: VecDeque::new(),
            queued: 0,
            end: None,
            cancelled: false,
            task: None,
        }),
        ready: Notify::new(),
        room: Notify::new(),
    });
    let id = {
        let mut table = calls();
        let table = table.get_or_insert_with(HashMap::new);
        // Under the table's lock, so `release_session` finds every call it allowed.
        if !crate::session::is_open(session) {
            return Err("CLOSED".into());
        }
        if table.len() >= MAX_CALLS {
            return Err(LIMIT.into());
        }
        let mut id = NEXT_CALL.fetch_add(1, Ordering::Relaxed);
        while id == 0 || table.contains_key(&id) {
            id = NEXT_CALL.fetch_add(1, Ordering::Relaxed);
        }
        table.insert(id, call.clone());
        id
    };
    // Hold the state lock across the spawn, so cancellation always finds the task.
    let mut state = call.state();
    let task = runtime.spawn(run(call.clone(), target));
    state.task = Some(task.abort_handle());
    Ok(id)
}

/// Extra request metadata: lower-case ASCII names and printable values, without
/// the names the transport owns (the same rule as the Node transport).
fn metadata(json: &str) -> Option<HeaderMap> {
    let serde_json::Value::Object(fields) = serde_json::from_str(json).ok()? else {
        return None;
    };
    let mut headers = HeaderMap::new();
    let mut size = 0;
    for (key, value) in fields {
        let value = value.as_str()?;
        if key.is_empty()
            || !key
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.-".contains(&b))
            || key.starts_with("grpc-")
            || key.starts_with("content-")
            || key.ends_with("-bin")
            || ["host", "connection", "te", "user-agent"].contains(&key.as_str())
            || !value.bytes().all(|b| (0x20..0x7f).contains(&b))
        {
            return None;
        }
        size += key.len() + value.len() + 32;
        if size > MAX_HEADER_BYTES {
            return None;
        }
        headers.insert(
            HeaderName::from_bytes(key.as_bytes()).ok()?,
            HeaderValue::from_str(value).ok()?,
        );
    }
    Some(headers)
}

/// Ends its call with RUNTIME_PANIC if the task drops it before `run` finishes the
/// call, so a panic in the task fails the pending `grpc_next` instead of hanging (#285).
struct Ending(Arc<Call>);
impl Drop for Ending {
    fn drop(&mut self) {
        // Cancellation drops the task too (on this thread: `cancel` only schedules it).
        let unfinished = {
            let state = self.0.state();
            state.end.is_none() && !state.cancelled
        };
        if unfinished {
            self.0.finish(Err("RUNTIME_PANIC"));
        }
    }
}

async fn run(call: Arc<Call>, target: Target) {
    let _ending = Ending(call.clone());
    let origin = target.origin.clone();
    let outcome = if call.kind == KIND_UNARY {
        let started = Instant::now();
        match timeout(call.timeout, exchange(&call, target)).await {
            // The server enforces the same deadline (grpc-timeout) and may answer first:
            // DEADLINE_EXCEEDED, or CANCELLED from tonic-based servers such as Zaino. Once
            // our own deadline has passed, either is this call's timeout.
            Ok(Err("STATUS_1" | "STATUS_4")) if started.elapsed() >= call.timeout => Err("TIMEOUT"),
            Ok(outcome) => outcome,
            Err(_) => Err("TIMEOUT"),
        }
    } else {
        exchange(&call, target).await
    };
    // A failed connection, or one too slow to answer, is not reused (as on Node).
    if matches!(outcome, Err(UNAVAILABLE | "TIMEOUT" | "TRANSPORT_ERROR")) {
        retire(&origin.key, None);
    }
    call.finish(outcome);
}

async fn exchange(call: &Call, target: Target) -> Outcome {
    let Target {
        origin,
        path,
        request,
        headers,
        limits,
    } = target;
    let opening = async {
        let (sender, lease) = connection(&origin).await?;
        let mut sender = sender.ready().await.map_err(|_| {
            retire(&origin.key, Some(lease.generation));
            UNAVAILABLE
        })?;
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(format!("{}{path}", origin.base))
            .header("content-type", "application/grpc")
            .header("te", "trailers")
            .header("grpc-accept-encoding", "identity");
        if call.kind == KIND_UNARY {
            builder = builder.header("grpc-timeout", grpc_timeout(call.timeout));
        }
        let mut http = builder.body(()).map_err(|_| "INVALID_ARGUMENT")?;
        http.headers_mut().extend(headers);
        let (response, mut body) = sender.send_request(http, false).map_err(|error| {
            retire(&origin.key, Some(lease.generation));
            h2_failure(&error)
        })?;
        let mut frame = Vec::with_capacity(5 + request.len());
        frame.push(0);
        frame.extend_from_slice(&(request.len() as u32).to_be_bytes());
        frame.extend_from_slice(&request);
        body.send_data(Bytes::from(frame), true)
            .map_err(|error| h2_failure(&error))?;
        let response = response.await.map_err(|error| h2_failure(&error))?;
        Ok::<_, &'static str>((response, lease))
    };
    let (response, _lease) = if call.kind == KIND_UNTIL_OPEN {
        timeout(call.timeout, opening)
            .await
            .unwrap_or(Err("TIMEOUT"))?
    } else {
        opening.await?
    };
    let (parts, mut body) = response.into_parts();
    if response_headers(parts.status.as_u16(), &parts.headers)? {
        return Ok(()); // Trailers-Only, OK
    }
    let mut frames = Frames::new(limits);
    while let Some(chunk) = body.data().await {
        let chunk = chunk.map_err(|error| h2_failure(&error))?;
        let _ = body.flow_control().release_capacity(chunk.len());
        for message in frames.push(&chunk)? {
            call.push(message).await?;
        }
    }
    frames.finish()?;
    let trailers = body
        .trailers()
        .await
        .map_err(|error| h2_failure(&error))?
        .ok_or(PROTOCOL)?;
    status(&trailers)
}

fn grpc_timeout(timeout: Duration) -> HeaderValue {
    let ms = timeout.as_millis();
    let value = if ms < 100_000_000 {
        format!("{ms}m")
    } else {
        format!("{}S", timeout.as_secs())
    };
    HeaderValue::from_str(&value).expect("ASCII digits")
}

fn h2_failure(error: &h2::Error) -> &'static str {
    match error.reason() {
        // The gRPC HTTP/2 mapping of RST_STREAM codes.
        Some(h2::Reason::CANCEL) => STATUS[1],
        Some(h2::Reason::ENHANCE_YOUR_CALM) => STATUS[8],
        Some(h2::Reason::INADEQUATE_SECURITY) => STATUS[7],
        Some(h2::Reason::REFUSED_STREAM) => UNAVAILABLE,
        Some(_) if !error.is_go_away() && !error.is_io() => STATUS[13],
        _ => UNAVAILABLE,
    }
}

/// Checks response headers; true when they end the call with OK (Trailers-Only).
fn response_headers(code: u16, headers: &HeaderMap) -> Result<bool, &'static str> {
    let media = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if media.starts_with("application/grpc-web") {
        return Err("GRPC_WEB_ENDPOINT");
    }
    if code != 200 {
        // The gRPC specification's mapping of HTTP status codes.
        return Err(match code {
            400 => STATUS[13],
            401 => STATUS[16],
            403 => STATUS[7],
            404 => STATUS[12],
            429 | 502..=504 => UNAVAILABLE,
            _ => STATUS[2],
        });
    }
    let grpc = media == "application/grpc"
        || media.starts_with("application/grpc+")
        || media.starts_with("application/grpc;");
    let trailers_only = headers.contains_key("grpc-status");
    if !(grpc || media.is_empty() && trailers_only)
        || headers
            .get("grpc-encoding")
            .is_some_and(|v| v.as_bytes() != b"identity")
    {
        return Err(PROTOCOL);
    }
    if trailers_only {
        status(headers)?;
        return Ok(true);
    }
    Ok(false)
}

fn status(fields: &HeaderMap) -> Outcome {
    let code = fields
        .get("grpc-status")
        .and_then(|v| v.to_str().ok())
        .filter(|v| (1..=2).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|n| *n < STATUS.len())
        .ok_or(PROTOCOL)?;
    if code == 0 { Ok(()) } else { Err(STATUS[code]) }
}

/// Length-prefixed gRPC messages from the DATA frames, within the call's limits.
struct Frames {
    pending: Vec<u8>,
    limits: Limits,
    total: usize,
    count: usize,
}

impl Frames {
    fn new(limits: Limits) -> Self {
        Self {
            pending: Vec::new(),
            limits,
            total: 0,
            count: 0,
        }
    }
    fn push(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, &'static str> {
        self.pending.extend_from_slice(chunk);
        let mut messages = Vec::new();
        let mut at = 0;
        while self.pending.len() - at >= 5 {
            // Compression is not negotiated: grpc-accept-encoding is identity.
            if self.pending[at] != 0 {
                return Err(PROTOCOL);
            }
            let length =
                u32::from_be_bytes(self.pending[at + 1..at + 5].try_into().unwrap()) as usize;
            if length > self.limits.message || length > self.limits.total - self.total {
                return Err(LIMIT);
            }
            if self.pending.len() - at - 5 < length {
                break;
            }
            self.count += 1;
            if self.count > MAX_MESSAGES {
                return Err(LIMIT);
            }
            self.total += length;
            messages.push(self.pending[at + 5..at + 5 + length].to_vec());
            at += 5 + length;
        }
        self.pending.drain(..at);
        Ok(messages)
    }
    fn finish(&self) -> Outcome {
        if self.pending.is_empty() {
            Ok(())
        } else {
            Err(PROTOCOL)
        }
    }
}

// ---- connections ------------------------------------------------------------------

#[derive(Clone)]
struct Origin {
    /// `scheme://authority`, the authority exactly as given (an explicit port is kept).
    base: String,
    key: String,
    tls: bool,
    host: String,
    port: u16,
}

impl Origin {
    fn parse(url: &str) -> Option<Self> {
        let uri: Uri = url.parse().ok()?;
        let tls = match uri.scheme_str()? {
            "https" => true,
            "http" => false,
            _ => return None,
        };
        let authority = uri.authority()?;
        if authority.as_str().contains('@')
            || !matches!(uri.path(), "" | "/")
            || uri.query().is_some()
        {
            return None;
        }
        let host = authority.host();
        let host = host
            .strip_prefix('[')
            .and_then(|h| h.strip_suffix(']'))
            .unwrap_or(host);
        if host.is_empty() {
            return None;
        }
        let port = authority.port_u16().unwrap_or(if tls { 443 } else { 80 });
        let base = format!("{}://{}", if tls { "https" } else { "http" }, authority);
        Some(Self {
            key: base.to_ascii_lowercase(),
            base,
            tls,
            host: host.to_owned(),
            port,
        })
    }
}

struct Pooled {
    sender: SendRequest<Bytes>,
    generation: u64,
    leases: Arc<AtomicUsize>,
    used: Instant,
}

/// One in-flight call's hold on its connection; the idle timer ignores held connections.
struct Lease {
    generation: u64,
    leases: Arc<AtomicUsize>,
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.leases.fetch_sub(1, Ordering::AcqRel);
    }
}

static POOL: Mutex<Option<HashMap<String, Pooled>>> = Mutex::new(None);
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn pool() -> std::sync::MutexGuard<'static, Option<HashMap<String, Pooled>>> {
    POOL.lock().unwrap_or_else(|p| p.into_inner())
}

fn lease(entry: &mut Pooled) -> (SendRequest<Bytes>, Lease) {
    entry.used = Instant::now();
    entry.leases.fetch_add(1, Ordering::AcqRel);
    (
        entry.sender.clone(),
        Lease {
            generation: entry.generation,
            leases: entry.leases.clone(),
        },
    )
}

/// Drops the pooled connection (of `generation`, if given): new calls open a fresh one,
/// and the old one closes once its open streams end.
fn retire(key: &str, generation: Option<u64>) {
    let mut pool = pool();
    if let Some(pool) = pool.as_mut()
        && pool
            .get(key)
            .is_some_and(|p| generation.is_none_or(|g| g == p.generation))
    {
        pool.remove(key);
    }
}

fn tls() -> Result<&'static tokio_rustls::TlsConnector, &'static str> {
    static CONNECTOR: OnceLock<Option<tokio_rustls::TlsConnector>> = OnceLock::new();
    CONNECTOR
        .get_or_init(|| {
            let roots = rustls::RootCertStore {
                roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
            };
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let mut config = rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .ok()?
                .with_root_certificates(roots)
                .with_no_client_auth();
            config.alpn_protocols = vec![b"h2".to_vec()];
            Some(tokio_rustls::TlsConnector::from(Arc::new(config)))
        })
        .as_ref()
        .ok_or("TRANSPORT_ERROR")
}

async fn connection(origin: &Origin) -> Result<(SendRequest<Bytes>, Lease), &'static str> {
    if let Some(entry) = pool().as_mut().and_then(|p| p.get_mut(&origin.key)) {
        return Ok(lease(entry));
    }
    let tcp = tokio::net::TcpStream::connect((origin.host.as_str(), origin.port))
        .await
        .map_err(|_| UNAVAILABLE)?;
    let _ = tcp.set_nodelay(true);
    let builder = {
        let mut builder = h2::client::Builder::new();
        builder
            .enable_push(false)
            .initial_window_size(2 * 1024 * 1024)
            .initial_connection_window_size(4 * 1024 * 1024)
            .max_header_list_size(16 * 1024);
        builder
    };
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    let sender = if origin.tls {
        let name = rustls::pki_types::ServerName::try_from(origin.host.clone())
            .map_err(|_| "INVALID_ARGUMENT")?;
        let stream = tls()?
            .connect(name, tcp)
            .await
            // Certificate and handshake failures are configuration, not a blip to retry.
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::InvalidData {
                    "TRANSPORT_ERROR"
                } else {
                    UNAVAILABLE
                }
            })?;
        if stream
            .get_ref()
            .1
            .alpn_protocol()
            .is_some_and(|p| p != b"h2")
        {
            return Err(PROTOCOL);
        }
        drive(builder.handshake(stream).await, &origin.key, generation)?
    } else {
        // Plain http:// is HTTP/2 with prior knowledge (h2c), as gRPC clients do.
        drive(builder.handshake(tcp).await, &origin.key, generation)?
    };
    let mut entry = Pooled {
        sender,
        generation,
        leases: Arc::new(AtomicUsize::new(0)),
        used: Instant::now(),
    };
    let leased = lease(&mut entry);
    pool()
        .get_or_insert_with(HashMap::new)
        .insert(origin.key.clone(), entry);
    tokio::spawn(idle(origin.key.clone(), generation));
    Ok(leased)
}

fn drive<C>(
    handshake: Result<(SendRequest<Bytes>, C), h2::Error>,
    key: &str,
    generation: u64,
) -> Result<SendRequest<Bytes>, &'static str>
where
    C: Future<Output = Result<(), h2::Error>> + Send + 'static,
{
    let (sender, connection) = handshake.map_err(|_| UNAVAILABLE)?;
    let key = key.to_owned();
    tokio::spawn(async move {
        let _ = connection.await;
        retire(&key, Some(generation));
    });
    Ok(sender)
}

/// Closes a pooled connection unused for `IDLE`.
async fn idle(key: String, generation: u64) {
    loop {
        tokio::time::sleep(IDLE).await;
        let mut pool = pool();
        let Some(pool) = pool.as_mut() else { return };
        match pool.get(&key) {
            Some(entry) if entry.generation == generation => {
                if entry.leases.load(Ordering::Acquire) == 0 && entry.used.elapsed() >= IDLE {
                    pool.remove(&key);
                    return;
                }
            }
            _ => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn panic_now() {
        panic!("test panic");
    }

    /// Test-only calls that panic in `deferred` itself or in the task it spawns (#285).
    pub(super) fn panic_hook<F: FnOnce(Vec<u8>) + Send + 'static>(
        name: &str,
        finish: F,
    ) -> Result<(), F> {
        match name {
            "__test_panic_now" => {
                let _finish = finish;
                panic_now();
                Ok(())
            }
            "__test_panic_task" => {
                runtime().unwrap().spawn(async move {
                    let _finish = finish;
                    panic_now();
                });
                Ok(())
            }
            _ => Err(finish),
        }
    }

    #[test]
    fn a_panic_in_the_call_task_ends_its_call() {
        let call = Arc::new(Call {
            session: 0,
            kind: KIND_UNARY,
            timeout: Duration::from_secs(60),
            state: Mutex::new(State {
                queue: VecDeque::new(),
                queued: 0,
                end: None,
                cancelled: false,
                task: None,
            }),
            ready: Notify::new(),
            room: Notify::new(),
        });
        let id = u32::MAX - 7;
        calls()
            .get_or_insert_with(HashMap::new)
            .insert(id, call.clone());
        let (tx, rx) = std::sync::mpsc::channel();
        let next = Args(vec![Value::U32(id)]);
        assert!(deferred("grpc_next", &next, move |bytes| tx.send(bytes).unwrap()).is_ok());
        runtime().unwrap().spawn(async move {
            let _ending = Ending(call);
            panic_now();
        });
        let result = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(result, wire::error("RUNTIME_PANIC"));
        assert!(lookup(id).is_none());
    }

    #[test]
    fn origins_keep_the_authority_and_refuse_paths_and_credentials() {
        let origin = Origin::parse("https://testnet.zec.rocks:443").unwrap();
        assert_eq!(origin.base, "https://testnet.zec.rocks:443");
        assert_eq!(
            (origin.host.as_str(), origin.port, origin.tls),
            ("testnet.zec.rocks", 443, true)
        );
        let origin = Origin::parse("http://[::1]:9067/").unwrap();
        assert_eq!(
            (origin.host.as_str(), origin.port, origin.tls),
            ("::1", 9067, false)
        );
        assert_eq!(Origin::parse("https://example.com").unwrap().port, 443);
        for bad in [
            "ftp://example.com",
            "https://user@example.com",
            "https://example.com/path",
            "https://example.com/?q",
            "example.com:443",
        ] {
            assert!(Origin::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn frames_split_join_and_bound_messages() {
        let limits = Limits {
            message: 4,
            total: 6,
        };
        let mut frames = Frames::new(limits);
        assert!(frames.push(&[0, 0, 0]).unwrap().is_empty());
        assert!(frames.finish().is_err());
        assert_eq!(
            frames.push(&[0, 2, 7, 8, 0, 0, 0, 0, 0]).unwrap(),
            vec![vec![7, 8], vec![]]
        );
        assert!(frames.finish().is_ok());
        assert_eq!(Frames::new(limits).push(&[0, 0, 0, 0, 5]), Err(LIMIT));
        assert_eq!(Frames::new(limits).push(&[1, 0, 0, 0, 0]), Err(PROTOCOL));
        let mut frames = Frames::new(limits);
        frames.push(&[0, 0, 0, 0, 4, 1, 2, 3, 4]).unwrap();
        assert_eq!(frames.push(&[0, 0, 0, 0, 3]), Err(LIMIT));
    }

    #[test]
    fn response_headers_name_grpc_web_and_map_http_status() {
        let headers = |pairs: &[(&'static str, &'static str)]| {
            let mut map = HeaderMap::new();
            for (k, v) in pairs {
                map.insert(*k, HeaderValue::from_static(v));
            }
            map
        };
        let web = headers(&[("content-type", "application/grpc-web-text+proto")]);
        assert_eq!(response_headers(200, &web), Err("GRPC_WEB_ENDPOINT"));
        assert_eq!(response_headers(404, &web), Err("GRPC_WEB_ENDPOINT"));
        assert_eq!(response_headers(404, &headers(&[])), Err("STATUS_12"));
        assert_eq!(response_headers(503, &headers(&[])), Err(UNAVAILABLE));
        let html = headers(&[("content-type", "text/html")]);
        assert_eq!(response_headers(200, &html), Err(PROTOCOL));
        let grpc = headers(&[("content-type", "application/grpc+proto")]);
        assert_eq!(response_headers(200, &grpc), Ok(false));
        let only = headers(&[("content-type", "application/grpc"), ("grpc-status", "5")]);
        assert_eq!(response_headers(200, &only), Err("STATUS_5"));
        let ok = headers(&[("grpc-status", "0")]);
        assert_eq!(response_headers(200, &ok), Ok(true));
        let gzip = headers(&[
            ("content-type", "application/grpc"),
            ("grpc-encoding", "gzip"),
        ]);
        assert_eq!(response_headers(200, &gzip), Err(PROTOCOL));
        assert_eq!(status(&headers(&[("grpc-status", "17")])), Err(PROTOCOL));
        assert_eq!(status(&headers(&[("grpc-status", "+1")])), Err(PROTOCOL));
    }

    #[test]
    fn metadata_follows_the_node_rule() {
        assert_eq!(metadata(r#"{"x-api-key":"abc"}"#).unwrap().len(), 1);
        for bad in [
            r#"{"X-Upper":"a"}"#,
            r#"{"grpc-timeout":"1S"}"#,
            r#"{"content-type":"a"}"#,
            r#"{"key-bin":"a"}"#,
            r#"{"te":"a"}"#,
            r#"{"x":"line\nbreak"}"#,
            r#"{"x":1}"#,
            r#"["x"]"#,
        ] {
            assert!(metadata(bad).is_none(), "{bad}");
        }
        let big = format!(r#"{{"x":"{}"}}"#, "a".repeat(MAX_HEADER_BYTES));
        assert!(metadata(&big).is_none());
    }
}
