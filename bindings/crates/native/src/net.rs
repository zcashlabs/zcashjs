//! TCP connection setup shared by the gRPC transport and the voting engine's HTTP (#428).
//!
//! [`connect`] races a host's resolved addresses in the manner of Happy Eyeballs (RFC 8305):
//! address families alternate, starting with the resolver's first choice, and a new
//! attempt starts every [`ATTEMPT_DELAY`] or as soon as one fails, while the earlier ones
//! keep going. The first connection wins; the rest are dropped. On a network whose IPv6
//! is broken (an AAAA record and a route, but packets dropped) a connection reaches IPv4
//! after the delay rather than waiting on IPv6 until the call's deadline, as trying the
//! addresses one after another (tokio's `TcpStream::connect`) does.
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::task::Poll;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::time::Instant;

/// RFC 8305's recommended Connection Attempt Delay.
pub(crate) const ATTEMPT_DELAY: Duration = Duration::from_millis(250);

/// Why [`connect`] failed: the name did not resolve (to any address), or no address
/// accepted a connection. Callers report the two apart (#431).
#[derive(Debug)]
pub(crate) enum Failure {
    Resolve(io::Error),
    Connect(io::Error),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Resolve(error) => write!(f, "resolve: {error}"),
            Failure::Connect(error) => write!(f, "connect: {error}"),
        }
    }
}

/// A TCP connection to `host:port`, racing its resolved addresses (see the module).
pub(crate) async fn connect(host: &str, port: u16) -> Result<TcpStream, Failure> {
    let addresses: Vec<_> = tokio::net::lookup_host((host, port))
        .await
        .map_err(Failure::Resolve)?
        .collect();
    if addresses.is_empty() {
        return Err(Failure::Resolve(io::Error::new(
            io::ErrorKind::NotFound,
            "the name resolved to no address",
        )));
    }
    race(interleave(addresses), ATTEMPT_DELAY)
        .await
        .map_err(Failure::Connect)
}

/// `addresses` with families alternating, the first address's family first, each
/// family in the resolver's order (RFC 8305 section 4).
pub(crate) fn interleave(addresses: Vec<SocketAddr>) -> Vec<SocketAddr> {
    let Some(first) = addresses.first() else {
        return addresses;
    };
    let preferred = first.is_ipv6();
    let (ours, others): (Vec<_>, Vec<_>) = addresses
        .into_iter()
        .partition(|address| address.is_ipv6() == preferred);
    let mut out = Vec::with_capacity(ours.len() + others.len());
    let (mut ours, mut others) = (ours.into_iter(), others.into_iter());
    loop {
        match (ours.next(), others.next()) {
            (None, None) => return out,
            (a, b) => out.extend(a.into_iter().chain(b)),
        }
    }
}

type Attempt = Pin<Box<dyn Future<Output = io::Result<TcpStream>> + Send>>;

/// Connects to the first of `addresses` that answers, starting the next attempt each
/// `delay`, or at once when one fails. Fails with the last error when all have failed.
pub(crate) async fn race(addresses: Vec<SocketAddr>, delay: Duration) -> io::Result<TcpStream> {
    let mut waiting = addresses.into_iter();
    let mut attempts: Vec<Attempt> = Vec::new();
    let mut last_error = None;
    let mut timer = Box::pin(tokio::time::sleep(delay));
    std::future::poll_fn(move |cx| {
        loop {
            let mut failed = false;
            let mut i = 0;
            while i < attempts.len() {
                match attempts[i].as_mut().poll(cx) {
                    Poll::Ready(Ok(tcp)) => return Poll::Ready(Ok(tcp)),
                    Poll::Ready(Err(error)) => {
                        last_error = Some(error);
                        failed = true;
                        drop(attempts.swap_remove(i));
                    }
                    Poll::Pending => i += 1,
                }
            }
            let due = failed || attempts.is_empty() || timer.as_mut().poll(cx).is_ready();
            if due && let Some(address) = waiting.next() {
                attempts.push(Box::pin(TcpStream::connect(address)));
                timer.as_mut().reset(Instant::now() + delay);
                // Poll the new attempt and the reset timer, so both can wake this task.
                continue;
            }
            if attempts.is_empty() {
                return Poll::Ready(Err(last_error.take().unwrap_or_else(|| {
                    io::Error::new(io::ErrorKind::NotFound, "no address to connect to")
                })));
            }
            return Poll::Pending;
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    fn v4(last: u8) -> SocketAddr {
        (Ipv4Addr::new(10, 0, 0, last), 443).into()
    }
    fn v6(last: u16) -> SocketAddr {
        (Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, last), 443).into()
    }

    #[test]
    fn families_alternate_from_the_resolvers_first_choice() {
        assert_eq!(
            interleave(vec![v6(1), v6(2), v6(3), v4(1), v4(2)]),
            vec![v6(1), v4(1), v6(2), v4(2), v6(3)]
        );
        assert_eq!(
            interleave(vec![v4(1), v6(1), v6(2)]),
            vec![v4(1), v6(1), v6(2)]
        );
        assert_eq!(interleave(vec![v4(1), v4(2)]), vec![v4(1), v4(2)]);
        assert_eq!(interleave(Vec::new()), Vec::new());
    }

    /// The first address blackholes (192.0.2.1 is TEST-NET-1: never routed, so a SYN to it
    /// is dropped, or refused at once where there is no route at all). Tried one after
    /// another, the connection would wait on it for the OS's connect timeout (a minute or
    /// more); raced, it reaches the local listener after the attempt delay.
    #[tokio::test]
    async fn a_blackholed_address_does_not_hold_up_the_next() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local = listener.local_addr().unwrap();
        let blackhole: SocketAddr = (Ipv4Addr::new(192, 0, 2, 1), local.port()).into();
        let started = std::time::Instant::now();
        let tcp = tokio::time::timeout(
            Duration::from_secs(3),
            race(vec![blackhole, local], ATTEMPT_DELAY),
        )
        .await
        .expect("raced past the blackholed address")
        .unwrap();
        assert_eq!(tcp.peer_addr().unwrap(), local);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
    }

    /// A refused attempt starts the next one at once, without waiting out the delay.
    #[tokio::test]
    async fn a_refused_address_moves_on_at_once() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let refused = closed.local_addr().unwrap();
        drop(closed);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local = listener.local_addr().unwrap();
        let tcp = tokio::time::timeout(
            Duration::from_secs(5),
            race(vec![refused, local], Duration::from_secs(30)),
        )
        .await
        .expect("did not wait out the attempt delay")
        .unwrap();
        assert_eq!(tcp.peer_addr().unwrap(), local);
    }

    #[tokio::test]
    async fn every_address_failing_reports_the_last_error() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let refused = closed.local_addr().unwrap();
        drop(closed);
        let error = race(vec![refused, refused], ATTEMPT_DELAY)
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::ConnectionRefused);
        let error = race(Vec::new(), ATTEMPT_DELAY).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        // The public entry resolves the name, then races.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(connect("127.0.0.1", port).await.is_ok());
    }

    /// A name that does not resolve fails as such, apart from a refused connection (#431).
    #[tokio::test]
    async fn a_resolve_failure_is_told_apart_from_a_connect_failure() {
        let failure = connect("zakura-no-such-host.invalid", 443)
            .await
            .unwrap_err();
        assert!(matches!(failure, Failure::Resolve(_)), "{failure}");
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let failure = connect("127.0.0.1", port).await.unwrap_err();
        assert!(matches!(failure, Failure::Connect(_)), "{failure}");
    }
}
