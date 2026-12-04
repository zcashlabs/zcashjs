//! The voting engine's own HTTP on native targets (#346).
//!
//! On React Native the round driver's requests (vote chain, helpers, vote-tree sync and
//! PIR, with tier-1 PIR queries of about 1.6 MB and responses up to 8 MiB) never reach
//! JavaScript: [`NativeRoute`] performs them here, over hyper (HTTP/1.1 and HTTP/2) and
//! the TLS stack the gRPC transport uses (rustls, ring, Mozilla's roots from
//! webpki-roots). It keeps the properties of the `fetch` path it replaces:
//!
//! - **No cookies or credentials.** There is no cookie jar: a `Set-Cookie` is never
//!   stored, and the request headers a browser's `fetch` forbids (`Cookie`, `Host`,
//!   `Referer`, `Origin`, hop-by-hop headers, `Proxy-*`, `Sec-*`) are never sent from
//!   the engine's own headers. URLs with credentials are refused.
//! - **No redirects.** A 3xx response is returned to zcash_voting as received, never
//!   followed (as its `RouteHttp` contract asks).
//! - **Deadlines.** One deadline covers the whole request, waiting for a slot, connection
//!   setup, upload and the body read; connection setup also stops at the request's
//!   connection budget, as a failure before dispatch.
//! - **Cancellation (#297).** Cancelling the run ([`Net::cancel`]) fails requests not yet
//!   sent as never sent, requests in flight as possibly delivered (their connection is
//!   dropped), and every later request at once.
//! - **Concurrency (#294).** A run performs at most its limit of requests at once; the
//!   others wait for a slot, their deadline running.
//! - **Bounded bodies.** A response past its limit (by `Content-Length`, or while read)
//!   is refused, and read no further.
//!
//! Every request runs on one Tokio thread (`zakura-voting-http`), not on the driver's
//! thread: a proof running on the driver never stalls a transfer. Connections are kept
//! per origin (one multiplexed HTTP/2 connection, or idle HTTP/1.1 connections) and closed
//! after [`IDLE`] unused.
use bytes::Bytes;
use http::{HeaderName, HeaderValue, Method, Request, Uri};
use http_body_util::{BodyExt, Full};
use hyper::client::conn::{http1, http2};
use hyper_util::rt::{TokioExecutor, TokioIo};
use std::collections::HashMap;
use std::future::Future;
use std::pin::pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::Poll;
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use tokio::time::{Instant, timeout_at};
use tokio_rustls::rustls;
use zcashjs_bindings_voting::zcash_voting::{
    RouteError, RouteFuture, RouteHttp, RouteRequest, RouteResponse,
};

type Body = Full<Bytes>;

/// How long a pooled connection stays open unused.
pub const IDLE: Duration = Duration::from_secs(30);
/// Idle HTTP/1.1 connections kept per origin.
const IDLE_PER_ORIGIN: usize = 8;
/// The most requests a run may perform at once (as `maxConcurrentRequests` allows).
pub const MAX_CONCURRENCY: usize = 256;
/// How far ahead of the request's deadline connection setup gives up, so a stalled
/// connection is reported as never sent before zcash_voting's own deadline fires
/// (zcash_voting's direct route uses the same lead).
const CONNECT_LEAD: Duration = Duration::from_millis(25);

// ---- a run's network ---------------------------------------------------------------

/// One run's share of the network: its concurrency limit and its cancellation.
pub struct Net {
    permits: Arc<Semaphore>,
    cancelled: watch::Sender<bool>,
}

impl Net {
    /// A run performing at most `limit` requests at once (1 to [`MAX_CONCURRENCY`]).
    pub fn new(limit: usize) -> Arc<Self> {
        Arc::new(Self {
            permits: Arc::new(Semaphore::new(limit.clamp(1, MAX_CONCURRENCY))),
            cancelled: watch::Sender::new(false),
        })
    }

    /// Cancels the run (#297): requests waiting for a slot or a connection fail as
    /// never sent, requests in flight as possibly delivered, later requests at once.
    pub fn cancel(&self) {
        self.cancelled.send_replace(true);
    }

    fn is_cancelled(&self) -> bool {
        *self.cancelled.borrow()
    }

    /// Resolves once the run is cancelled.
    fn cancellation(&self) -> impl Future<Output = ()> + Send + 'static {
        let mut receiver = self.cancelled.subscribe();
        async move {
            // The sender lives as long as any request holds the run.
            let _ = receiver.wait_for(|cancelled| *cancelled).await;
        }
    }
}

/// zcash_voting's executor over the engine's own HTTP client.
pub struct NativeRoute {
    net: Arc<Net>,
    client: Arc<Client>,
}

impl NativeRoute {
    /// A route for one run over the process's shared connections.
    pub fn new(net: Arc<Net>) -> Self {
        Self {
            net,
            client: Client::shared(),
        }
    }

    #[cfg(test)]
    fn with_client(net: Arc<Net>, client: Arc<Client>) -> Self {
        Self { net, client }
    }
}

impl RouteHttp for NativeRoute {
    fn execute<'a>(
        &'a self,
        mut request: RouteRequest<'a>,
        on_dispatch: &'a (dyn Fn() + Send + Sync),
    ) -> RouteFuture<'a> {
        Box::pin(async move {
            let started = Instant::now();
            let prepared = Prepared::new(&mut request)?;
            if self.net.is_cancelled() {
                return Err(RouteError::before_dispatch("the run was cancelled"));
            }
            // One deadline for the whole request; connection setup (with the wait for a
            // slot) gives up a little earlier, or at the request's connection budget.
            let deadline = started.checked_add(request.timeout);
            let connect_by = deadline.map(|deadline| {
                let lead = CONNECT_LEAD.min(request.timeout / 4);
                let derived = deadline.checked_sub(lead).unwrap_or(deadline);
                match request
                    .connect_timeout
                    .and_then(|budget| started.checked_add(budget))
                {
                    Some(budget) => derived.min(budget),
                    None => derived,
                }
            });
            let (net, client) = (Arc::clone(&self.net), Arc::clone(&self.client));
            let key = prepared.key.clone();
            let connected = on_http(
                async move {
                    let cancelled = net.cancellation();
                    bounded(connect_by, cancelled, async move {
                        let permit = Arc::clone(&net.permits)
                            .acquire_owned()
                            .await
                            .map_err(|_| RouteError::before_dispatch("the run ended"))?;
                        let sender = client.checkout(&key).await?;
                        Ok((sender, permit, client))
                    })
                    .await
                    .unwrap_or_else(|stop| {
                        Err(RouteError::before_dispatch(match stop {
                            Stop::Cancelled => "the run was cancelled",
                            Stop::Deadline => "connection setup timed out",
                        }))
                    })
                },
                RouteError::before_dispatch,
            )
            .await?;
            // Connected: the next step writes the request, unless the run was cancelled since.
            if self.net.is_cancelled() {
                return Err(RouteError::before_dispatch("the run was cancelled"));
            }
            on_dispatch();
            let net = Arc::clone(&self.net);
            let max = request.max_response_bytes;
            on_http(
                async move {
                    let (sender, permit, client) = connected;
                    exchange(sender, permit, client, prepared, deadline, max, net).await
                },
                RouteError::after_dispatch,
            )
            .await
        })
    }

    fn enforces_connect_timeout(&self) -> bool {
        true
    }
}

/// Runs `work` on the HTTP thread and waits for it; dropping the wait aborts it (as
/// zcash_voting's own deadline does). `lost` names a task that never finished.
async fn on_http<T: Send + 'static>(
    work: impl Future<Output = Result<T, RouteError>> + Send + 'static,
    lost: fn(String) -> RouteError,
) -> Result<T, RouteError> {
    struct Aborting<T>(tokio::task::JoinHandle<T>);
    impl<T> Drop for Aborting<T> {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let Some(runtime) = runtime() else {
        return Err(RouteError::before_dispatch(
            "the engine's HTTP thread is unavailable",
        ));
    };
    let mut task = Aborting(runtime.spawn(work));
    match (&mut task.0).await {
        Ok(outcome) => outcome,
        Err(_) => Err(lost("the request task ended unfinished".into())),
    }
}

enum Stop {
    Cancelled,
    Deadline,
}

/// `work`, unless the run is cancelled or `deadline` passes first.
async fn bounded<T>(
    deadline: Option<Instant>,
    cancelled: impl Future<Output = ()>,
    work: impl Future<Output = T>,
) -> Result<T, Stop> {
    let mut work = pin!(work);
    let mut cancelled = pin!(cancelled);
    // Cancellation first: cancelling frees the slots of requests in flight, and a request
    // waiting for one must not take it (and go on to send) once the run is cancelled.
    let raced = std::future::poll_fn(|cx| {
        if cancelled.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(Stop::Cancelled));
        }
        if let Poll::Ready(value) = work.as_mut().poll(cx) {
            return Poll::Ready(Ok(value));
        }
        Poll::Pending
    });
    match deadline {
        Some(deadline) => timeout_at(deadline, raced)
            .await
            .unwrap_or(Err(Stop::Deadline)),
        None => raced.await,
    }
}

/// Sends the request and reads the response, holding the run's slot until it ends.
async fn exchange(
    sender: Sender,
    _permit: OwnedSemaphorePermit,
    client: Arc<Client>,
    prepared: Prepared,
    deadline: Option<Instant>,
    max: usize,
    net: Arc<Net>,
) -> Result<RouteResponse, RouteError> {
    let key = prepared.key.clone();
    let mut sender = sender;
    let request = prepared.into_request(&sender)?;
    let response = bounded(deadline, net.cancellation(), sender.send(request))
        .await
        .map_err(|stop| {
            RouteError::after_dispatch(match stop {
                Stop::Cancelled => "the run was cancelled",
                Stop::Deadline => "no response before the deadline",
            })
        })?
        .map_err(|error| RouteError::after_dispatch(format!("HTTP: {error}")))?;
    // A 3xx is returned as received, never followed: zcash_voting judges the configured
    // URL's answer (it rejects a vote-chain redirect), never another URL's.
    let status = response.status().as_u16();
    let headers: Vec<(String, String)> = response
        .headers()
        .iter()
        // Like fetch, never hand a cookie to the engine; nothing here stores one.
        .filter(|(name, _)| !matches!(name.as_str(), "set-cookie" | "set-cookie2"))
        .map(|(name, value)| {
            (
                name.as_str().to_owned(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect();
    let length = response
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if length.is_some_and(|length| length > max as u64) {
        return Err(RouteError::response_read(format!(
            "response body exceeds {max} bytes"
        )));
    }
    let mut incoming = response.into_body();
    let read = async {
        let mut body = Vec::with_capacity(length.map_or(0, |n| n as usize).min(max));
        while let Some(frame) = incoming.frame().await {
            let frame = frame.map_err(|error| format!("reading the body: {error}"))?;
            if let Ok(data) = frame.into_data() {
                if data.len() > max - body.len() {
                    return Err(format!("response body exceeds {max} bytes"));
                }
                body.extend_from_slice(&data);
            }
        }
        Ok(body)
    };
    let body = bounded(deadline, net.cancellation(), read)
        .await
        .map_err(|stop| {
            RouteError::response_read(match stop {
                Stop::Cancelled => "the run was cancelled",
                Stop::Deadline => "the body did not arrive before the deadline",
            })
        })?
        .map_err(RouteError::response_read)?;
    // Read to its end: an HTTP/1.1 connection may serve the next request.
    client.checkin(&key, sender);
    Ok(RouteResponse {
        status,
        headers,
        body,
    })
}

// ---- the host's own GETs -----------------------------------------------------------

/// The most a host GET reads: a config, a round or the round list.
pub const MAX_GET_BYTES: usize = 32 * 1024 * 1024;

type Gets = HashMap<String, Arc<Net>>;

/// Host GETs in flight, by the host's id: what cancels each.
static GETS: Mutex<Option<Gets>> = Mutex::new(None);

fn gets() -> std::sync::MutexGuard<'static, Option<Gets>> {
    GETS.lock().unwrap_or_else(|p| p.into_inner())
}

/// GET `url` over the engine's client (#371): the body of a 2xx response, or
/// `TRANSPORT_ERROR: <url>: <why>`. A 3xx is refused (`redirected.`), never followed,
/// and no cookie is sent or stored. On React Native the host fetches its configs,
/// rounds and round list this way: its own `fetch` follows redirects whatever
/// `redirect` asks, and on iOS re-attaches the app's cookies to the redirected request.
pub async fn get(route: &NativeRoute, url: &str, timeout: Duration) -> Result<Vec<u8>, String> {
    let failed = |why: &str| format!("TRANSPORT_ERROR: {url}: {why}");
    let request = RouteRequest {
        method: Method::GET,
        url,
        headers: &[],
        body: Vec::new(),
        timeout,
        connect_timeout: None,
        max_response_bytes: MAX_GET_BYTES,
    };
    let response = route
        .execute(request, &|| {})
        .await
        .map_err(|error| failed(&error.message))?;
    match response.status {
        200..=299 => Ok(response.body),
        300..=399 => Err(failed("redirected.")),
        status => Err(failed(&format!("HTTP {status}"))),
    }
}

/// Starts the host's GET `id` (see [`get`]) on the HTTP thread; `finish` takes its
/// outcome there. [`cancel_get`] stops it. INVALID_ARGUMENT for an id in use.
pub fn start_get(
    id: &str,
    url: String,
    timeout: Duration,
    finish: impl FnOnce(Result<Vec<u8>, String>) + Send + 'static,
) {
    start_get_with(id, url, timeout, Client::shared(), finish);
}

fn start_get_with(
    id: &str,
    url: String,
    timeout: Duration,
    client: Arc<Client>,
    finish: impl FnOnce(Result<Vec<u8>, String>) + Send + 'static,
) {
    let Some(runtime) = runtime() else {
        return finish(Err("RUNTIME_UNAVAILABLE".into()));
    };
    let net = Net::new(1);
    let registered = {
        let mut gets = gets();
        let gets = gets.get_or_insert_with(HashMap::new);
        let free = !id.is_empty() && id.len() <= 64 && !gets.contains_key(id);
        if free {
            gets.insert(id.to_owned(), Arc::clone(&net));
        }
        free
    };
    if !registered {
        return finish(Err("INVALID_ARGUMENT".into()));
    }
    // Forgets the id however the task ends, aborted included.
    struct Registered(String);
    impl Drop for Registered {
        fn drop(&mut self) {
            if let Some(gets) = gets().as_mut() {
                gets.remove(&self.0);
            }
        }
    }
    let registered = Registered(id.to_owned());
    runtime.spawn(async move {
        let route = NativeRoute { net, client };
        let outcome = get(&route, &url, timeout).await;
        // Unregistered before `finish`: the host may reuse the id once it has the outcome.
        drop(registered);
        finish(outcome);
    });
}

/// Cancels the host's GET `id`: it fails at once. Whether one was in flight.
pub fn cancel_get(id: &str) -> bool {
    let net = gets().as_ref().and_then(|gets| gets.get(id).cloned());
    net.inspect(|net| net.cancel()).is_some()
}

// ---- requests ----------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Key {
    tls: bool,
    host: String,
    port: u16,
}

/// A request checked and ready to send on either protocol.
struct Prepared {
    key: Key,
    method: Method,
    uri: Uri,
    authority: String,
    headers: Vec<(HeaderName, HeaderValue)>,
    body: Bytes,
}

/// Request headers `fetch` never lets a page set (the Fetch standard's forbidden
/// request headers), so the engine's requests carry no cookie, referrer or origin.
fn forbidden(name: &str) -> bool {
    matches!(
        name,
        "accept-charset"
            | "accept-encoding"
            | "access-control-request-headers"
            | "access-control-request-method"
            | "connection"
            | "content-length"
            | "cookie"
            | "cookie2"
            | "date"
            | "dnt"
            | "expect"
            | "host"
            | "keep-alive"
            | "origin"
            | "referer"
            | "set-cookie"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "via"
    ) || name.starts_with("proxy-")
        || name.starts_with("sec-")
}

impl Prepared {
    /// The request, its body taken (a PIR query is about 1.6 MB: never copied).
    fn new(request: &mut RouteRequest<'_>) -> Result<Self, RouteError> {
        let refuse = |why: &str| RouteError::before_dispatch(format!("{}: {why}", request.url));
        let uri: Uri = request.url.parse().map_err(|_| refuse("not a URL"))?;
        let tls = match uri.scheme_str() {
            Some("https") => true,
            Some("http") => false,
            _ => return Err(refuse("not an http(s) URL")),
        };
        let authority = uri.authority().ok_or_else(|| refuse("no host"))?;
        if authority.as_str().contains('@') {
            return Err(refuse("credentials in the URL"));
        }
        let host = authority.host();
        let host = host
            .strip_prefix('[')
            .and_then(|h| h.strip_suffix(']'))
            .unwrap_or(host);
        if host.is_empty() {
            return Err(refuse("no host"));
        }
        let port = authority.port_u16().unwrap_or(if tls { 443 } else { 80 });
        let mut headers = Vec::with_capacity(request.headers.len());
        for (name, value) in request.headers {
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| refuse("header"))?;
            if forbidden(name.as_str()) {
                continue;
            }
            let value = HeaderValue::from_str(value).map_err(|_| refuse("header"))?;
            headers.push((name, value));
        }
        Ok(Self {
            key: Key {
                tls,
                host: host.to_owned(),
                port,
            },
            method: request.method.clone(),
            authority: authority.as_str().to_owned(),
            uri,
            headers,
            body: Bytes::from(std::mem::take(&mut request.body)),
        })
    }

    fn into_request(self, sender: &Sender) -> Result<Request<Body>, RouteError> {
        let mut builder = Request::builder().method(self.method);
        builder = match sender {
            // HTTP/2 takes the scheme and authority from the URI.
            Sender::H2(_) => builder.uri(self.uri),
            // HTTP/1.1: the origin-form target, and the authority as Host.
            Sender::H1(_) => builder
                .uri(
                    self.uri
                        .path_and_query()
                        .map_or("/", |p| p.as_str())
                        .to_owned(),
                )
                .header(http::header::HOST, self.authority),
        };
        for (name, value) in self.headers {
            builder = builder.header(name, value);
        }
        builder
            .body(Full::new(self.body))
            .map_err(|error| RouteError::before_dispatch(format!("build the request: {error}")))
    }
}

// ---- connections -------------------------------------------------------------------

enum Sender {
    H1(http1::SendRequest<Body>),
    H2(http2::SendRequest<Body>),
}

impl Sender {
    async fn send(
        &mut self,
        request: Request<Body>,
    ) -> hyper::Result<http::Response<hyper::body::Incoming>> {
        match self {
            Sender::H1(sender) => {
                sender.ready().await?;
                sender.send_request(request).await
            }
            Sender::H2(sender) => {
                sender.ready().await?;
                sender.send_request(request).await
            }
        }
    }
}

#[derive(Default)]
struct Origin {
    /// Learned from the first connection: whether the origin speaks HTTP/2.
    h2: Option<bool>,
    shared: Option<(http2::SendRequest<Body>, Instant)>,
    idle: Vec<(http1::SendRequest<Body>, Instant)>,
    /// Held while a connection is set up to an origin that is (or may be) HTTP/2, so
    /// concurrent requests share one connection instead of each opening their own.
    connecting: Arc<tokio::sync::Mutex<()>>,
}

pub struct Client {
    tls: tokio_rustls::TlsConnector,
    origins: Mutex<HashMap<Key, Origin>>,
    reaping: std::sync::atomic::AtomicBool,
}

impl Client {
    fn new(roots: rustls::RootCertStore) -> Option<Arc<Self>> {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .ok()?
            .with_root_certificates(roots)
            .with_no_client_auth();
        config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        Some(Arc::new(Self {
            tls: tokio_rustls::TlsConnector::from(Arc::new(config)),
            origins: Mutex::new(HashMap::new()),
            reaping: std::sync::atomic::AtomicBool::new(false),
        }))
    }

    /// The process's client: Mozilla's roots, the same on every device (see grpc.rs).
    fn shared() -> Arc<Self> {
        static SHARED: OnceLock<Arc<Client>> = OnceLock::new();
        SHARED
            .get_or_init(|| {
                Self::new(rustls::RootCertStore {
                    roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
                })
                .expect("ring supports the default protocol versions")
            })
            .clone()
    }

    fn origins(&self) -> std::sync::MutexGuard<'_, HashMap<Key, Origin>> {
        self.origins.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// A pooled connection to `key`, if one can take a request now.
    fn pooled(&self, key: &Key) -> Option<Sender> {
        let mut origins = self.origins();
        let origin = origins.get_mut(key)?;
        if let Some((sender, used)) = &mut origin.shared {
            if !sender.is_closed() && used.elapsed() < IDLE {
                *used = Instant::now();
                return Some(Sender::H2(sender.clone()));
            }
            origin.shared = None;
        }
        while let Some((sender, used)) = origin.idle.pop() {
            if sender.is_ready() && used.elapsed() < IDLE {
                return Some(Sender::H1(sender));
            }
        }
        None
    }

    /// A connection for one request to `key`: pooled, or new.
    async fn checkout(self: &Arc<Self>, key: &Key) -> Result<Sender, RouteError> {
        if let Some(sender) = self.pooled(key) {
            return Ok(sender);
        }
        let (maybe_h2, connecting) = {
            let mut origins = self.origins();
            let origin = origins.entry(key.clone()).or_default();
            (
                key.tls && origin.h2 != Some(false),
                Arc::clone(&origin.connecting),
            )
        };
        let _connecting = if maybe_h2 {
            let guard = connecting.lock_owned().await;
            if let Some(sender) = self.pooled(key) {
                return Ok(sender);
            }
            Some(guard)
        } else {
            None
        };
        let sender = self.connect(key).await?;
        let mut origins = self.origins();
        let origin = origins.entry(key.clone()).or_default();
        origin.h2 = Some(matches!(sender, Sender::H2(_)));
        if let Sender::H2(shared) = &sender {
            origin.shared = Some((shared.clone(), Instant::now()));
        }
        drop(origins);
        self.reap();
        Ok(sender)
    }

    /// Returns an HTTP/1.1 connection whose response was read to its end.
    fn checkin(&self, key: &Key, sender: Sender) {
        let Sender::H1(sender) = sender else { return };
        if sender.is_closed() {
            return;
        }
        let mut origins = self.origins();
        let origin = origins.entry(key.clone()).or_default();
        if origin.idle.len() < IDLE_PER_ORIGIN {
            origin.idle.push((sender, Instant::now()));
        }
    }

    async fn connect(&self, key: &Key) -> Result<Sender, RouteError> {
        let failed = |what: &str, error: &dyn std::fmt::Display| {
            RouteError::before_dispatch(format!("{}:{} {what}: {error}", key.host, key.port))
        };
        // "resolve: ..." for a name that does not resolve, "connect: ..." when no address
        // accepts (#431).
        let tcp = crate::net::connect(&key.host, key.port)
            .await
            .map_err(|failure| {
                RouteError::before_dispatch(format!("{}:{} {failure}", key.host, key.port))
            })?;
        let _ = tcp.set_nodelay(true);
        if !key.tls {
            // Plain http:// is HTTP/1.1, as fetch speaks it.
            return h1(TokioIo::new(tcp))
                .await
                .map_err(|e| failed("HTTP/1.1", &e));
        }
        let name = rustls::pki_types::ServerName::try_from(key.host.clone())
            .map_err(|error| failed("server name", &error))?;
        let stream = self
            .tls
            .connect(name, tcp)
            .await
            .map_err(|error| failed("TLS", &error))?;
        if stream.get_ref().1.alpn_protocol() == Some(b"h2") {
            let (sender, connection) = http2::Builder::new(TokioExecutor::new())
                .initial_stream_window_size(2 * 1024 * 1024)
                .initial_connection_window_size(4 * 1024 * 1024)
                .max_header_list_size(64 * 1024)
                .handshake(TokioIo::new(stream))
                .await
                .map_err(|error| failed("HTTP/2", &error))?;
            tokio::spawn(connection);
            Ok(Sender::H2(sender))
        } else {
            h1(TokioIo::new(stream))
                .await
                .map_err(|e| failed("HTTP/1.1", &e))
        }
    }

    /// Closes connections unused for [`IDLE`], checking every [`IDLE`] while any is open.
    fn reap(self: &Arc<Self>) {
        use std::sync::atomic::Ordering;
        if self.reaping.swap(true, Ordering::AcqRel) {
            return;
        }
        let client = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(IDLE).await;
                let mut origins = client.origins();
                for origin in origins.values_mut() {
                    if origin
                        .shared
                        .as_ref()
                        .is_some_and(|(s, used)| s.is_closed() || used.elapsed() >= IDLE)
                    {
                        origin.shared = None;
                    }
                    origin
                        .idle
                        .retain(|(s, used)| !s.is_closed() && used.elapsed() < IDLE);
                }
                origins.retain(|_, origin| origin.shared.is_some() || !origin.idle.is_empty());
                if origins.is_empty() {
                    client.reaping.store(false, Ordering::Release);
                    return;
                }
            }
        });
    }

    /// Pooled connections, for tests.
    #[cfg(test)]
    fn pooled_count(&self) -> usize {
        self.origins()
            .values()
            .map(|o| o.idle.len() + usize::from(o.shared.is_some()))
            .sum()
    }
}

async fn h1<T>(io: TokioIo<T>) -> hyper::Result<Sender>
where
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (sender, connection) = http1::Builder::new().handshake(io).await?;
    tokio::spawn(connection);
    Ok(Sender::H1(sender))
}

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
                .name("zakura-voting-http".into())
                .spawn(move || runtime.block_on(std::future::pending::<()>()))
                .ok()?;
            Some(handle)
        })
        .as_ref()
}

#[cfg(test)]
mod tests;
