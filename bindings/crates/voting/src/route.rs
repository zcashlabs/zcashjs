//! The host's network as a `zcash_voting` route.
//!
//! `zcash_voting` sends helper posts, vote-chain calls and vote-tree sync
//! through one [`RouteHttp`] executor, and PIR through a fleet built over the
//! same route ([`pir_fleet`]). [`HostRoute`] is that executor: it hands every
//! request to the host (zcash.js, which uses the platform's `fetch`), so this
//! crate opens no connections of its own.

use std::{future::Future, pin::Pin, sync::Arc};

use zcash_voting::{
    config::ResolvedVotingConfig, HyperTransport, PirFleet, RouteError, RouteFuture, RouteHttp,
    RouteRequest, RouteResponse, VotingError,
};

/// One request for the host to perform.
///
/// The host must not follow redirects (return a 3xx response as received),
/// should abort after `timeout_ms`, and should stop reading the body past
/// `max_response_bytes`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub timeout_ms: u64,
    pub max_response_bytes: usize,
}

/// Why the host could not complete a request, relative to dispatch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostFailure {
    /// The request never left: the route is unavailable or the request was
    /// refused locally.
    BeforeDispatch(String),
    /// The request may have been delivered; no response arrived. Use this for
    /// any failure the host cannot place, such as a rejected `fetch`.
    AfterDispatch(String),
    /// Response headers arrived but the body could not be read completely.
    ResponseRead(String),
}

pub type HostFuture = Pin<Box<dyn Future<Output = Result<RouteResponse, HostFailure>> + Send>>;

/// The host's request executor.
pub trait HostFetch: Send + Sync + 'static {
    fn fetch(&self, request: HostRequest) -> HostFuture;
}

/// A [`RouteHttp`] executor over the host's network.
pub struct HostRoute<F>(F);

impl<F: HostFetch> HostRoute<F> {
    pub fn new(fetch: F) -> Self {
        Self(fetch)
    }
}

impl<F: HostFetch> RouteHttp for HostRoute<F> {
    fn execute<'a>(
        &'a self,
        request: RouteRequest<'a>,
        on_dispatch: &'a (dyn Fn() + Send + Sync),
    ) -> RouteFuture<'a> {
        let max_response_bytes = request.max_response_bytes;
        let host_request = HostRequest {
            method: request.method.as_str().to_string(),
            url: request.url.to_string(),
            headers: request.headers.to_vec(),
            body: request.body,
            timeout_ms: u64::try_from(request.timeout.as_millis()).unwrap_or(u64::MAX),
            max_response_bytes,
        };
        Box::pin(async move {
            // The host cannot report whether bytes left before a failure, so the
            // request counts as possibly delivered from the moment it is handed
            // over. Calling the hook early only makes classification more
            // conservative; calling it late could make an ambiguous POST look
            // safe to repeat.
            on_dispatch();
            match self.0.fetch(host_request).await {
                Ok(response) if response.body.len() > max_response_bytes => {
                    Err(RouteError::response_read(format!(
                        "response body exceeds {max_response_bytes} bytes"
                    )))
                }
                Ok(response) => Ok(response),
                Err(HostFailure::BeforeDispatch(message)) => {
                    Err(RouteError::before_dispatch(message))
                }
                Err(HostFailure::AfterDispatch(message)) => {
                    Err(RouteError::after_dispatch(message))
                }
                Err(HostFailure::ResponseRead(message)) => Err(RouteError::response_read(message)),
            }
        })
    }
}

/// The PIR fleet for `config`, sending every PIR request over `route`.
pub fn pir_fleet<R: RouteHttp>(
    config: &ResolvedVotingConfig,
    route: Arc<R>,
) -> Result<PirFleet, VotingError> {
    let endpoints: Vec<String> = config
        .pir_endpoints
        .iter()
        .map(|endpoint| endpoint.url.clone())
        .collect();
    let transport: Arc<dyn zcash_voting::pir::Transport> =
        Arc::new(HyperTransport::with_shared_route(route));
    PirFleet::new(&endpoints, config.pir_layout, transport)
}

/// A host that refuses every request before dispatch, for operations that
/// build an executor but make no request (recording a ballot).
#[derive(Clone, Copy, Debug, Default)]
pub struct Offline;

impl HostFetch for Offline {
    fn fetch(&self, _request: HostRequest) -> HostFuture {
        Box::pin(async {
            Err(HostFailure::BeforeDispatch(
                "no network for this operation".into(),
            ))
        })
    }
}

/// A host reached by polling: requests wait in a process-wide queue until the
/// host takes them ([`next_request`]) and answers ([`reply`]). Native front-ends
/// use it while the round driver runs on the owner thread and JavaScript, on
/// its own thread, performs each request with `fetch`. A request the host
/// never answers is ended by the SDK's own deadline; a late answer finds no
/// waiter and is dropped.
#[derive(Clone, Copy, Debug, Default)]
pub struct Queue;

type Reply = tokio::sync::oneshot::Sender<Result<RouteResponse, HostFailure>>;

#[derive(Default)]
struct Pending {
    next: u64,
    waiting: std::collections::VecDeque<(u64, HostRequest)>,
    replies: std::collections::BTreeMap<u64, Reply>,
}

static PENDING: std::sync::Mutex<Option<Pending>> = std::sync::Mutex::new(None);

impl HostFetch for Queue {
    fn fetch(&self, request: HostRequest) -> HostFuture {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        {
            let mut pending = PENDING.lock().unwrap_or_else(|p| p.into_inner());
            let pending = pending.get_or_insert_with(Pending::default);
            pending.next += 1;
            let id = pending.next;
            pending.waiting.push_back((id, request));
            pending.replies.insert(id, sender);
        }
        Box::pin(async move {
            receiver.await.unwrap_or_else(|_| {
                Err(HostFailure::AfterDispatch(
                    "host dropped the request".into(),
                ))
            })
        })
    }
}

/// The next request for the host to perform, with the id to answer it by.
pub fn next_request() -> Option<(u64, HostRequest)> {
    PENDING
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_mut()?
        .waiting
        .pop_front()
}

/// The host's answer to request `id`. Returns `false` when nothing is waiting
/// for it any more (its deadline passed).
pub fn reply(id: u64, outcome: Result<RouteResponse, HostFailure>) -> bool {
    let sender = PENDING
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_mut()
        .and_then(|p| p.replies.remove(&id));
    sender.is_some_and(|sender| sender.send(outcome).is_ok())
}
