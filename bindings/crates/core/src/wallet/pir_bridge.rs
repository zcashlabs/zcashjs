//! Poll-driven bridge for PIR clients (#88).
//!
//! The PIR clients are async and talk HTTP through a caller-owned transport; the wallet
//! engine has no network and no async runtime. A [`Task`] owns one client operation and
//! is polled by hand: whenever the operation waits on the network, [`Task::step`] hands
//! every waiting request to the host, which performs them with its `fetch` and returns
//! the answers in the next step. The client's own code runs unchanged; the wallet
//! database is never held across a network wait.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

/// One HTTP request the host must perform. The host must not collect more than
/// `max_bytes` of the response body.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub id: u64,
    pub method: &'static str,
    pub url: String,
    pub body: Vec<u8>,
    pub max_bytes: usize,
}

/// How a request ended, as the host reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    /// A successful (2xx) response body.
    Body(Vec<u8>),
    /// A non-success HTTP status.
    Status(u16),
    /// No response: the request failed or was cancelled before one arrived.
    Unavailable,
}

#[derive(Default)]
struct Slot {
    next: u64,
    /// Registered and not yet handed to the host.
    unsent: Vec<Request>,
    /// Handed to the host, waiting for its answer.
    sent: BTreeMap<u64, ()>,
    answers: BTreeMap<u64, Answer>,
    /// Wall clock in Unix milliseconds, as the host last reported it.
    now_ms: u64,
}

/// The host's network, shared by a task's client and the task itself.
#[derive(Clone, Default)]
pub struct Exchange(Arc<Mutex<Slot>>);

impl Exchange {
    fn slot(&self) -> std::sync::MutexGuard<'_, Slot> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Registers a request; the returned future resolves with the host's answer.
    pub fn request(
        &self,
        method: &'static str,
        url: String,
        body: Vec<u8>,
        max_bytes: usize,
    ) -> Pending {
        let mut slot = self.slot();
        slot.next += 1;
        let id = slot.next;
        slot.unsent.push(Request {
            id,
            method,
            url,
            body,
            max_bytes,
        });
        Pending {
            exchange: self.clone(),
            id,
        }
    }

    /// The host's clock, for clients that read wall time.
    pub fn now_ms(&self) -> u64 {
        self.slot().now_ms
    }
}

/// A request waiting for the host's answer.
pub struct Pending {
    exchange: Exchange,
    id: u64,
}

impl Future for Pending {
    type Output = Answer;
    fn poll(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Answer> {
        match self.exchange.slot().answers.remove(&self.id) {
            Some(answer) => Poll::Ready(answer),
            None => Poll::Pending,
        }
    }
}

/// What a step produced.
#[derive(Debug, PartialEq, Eq)]
pub enum Step<T> {
    /// Requests for the host to perform, all at once if it can; answer each by id.
    Requests(Vec<Request>),
    /// The operation finished.
    Done(T),
}

// Tasks are owned and polled on the wallet owner's thread, so operations need not be Send.
type Operation<T> = Pin<Box<dyn Future<Output = T>>>;

/// One client operation driven by the host.
pub struct Task<T> {
    exchange: Exchange,
    operation: Option<Operation<T>>,
}

impl<T> Task<T> {
    /// `start` receives the exchange to build its transport from.
    pub fn new<F>(start: impl FnOnce(Exchange) -> F) -> Self
    where
        F: Future<Output = T> + 'static,
    {
        let exchange = Exchange::default();
        let operation = Box::pin(start(exchange.clone()));
        Self {
            exchange,
            operation: Some(operation),
        }
    }

    /// Delivers `answers` to waiting requests (answers for unknown ids are ignored),
    /// records the host clock, and runs the operation until it waits on the network
    /// again or finishes.
    pub fn step(
        &mut self,
        answers: Vec<(u64, Answer)>,
        now_ms: u64,
    ) -> Result<Step<T>, &'static str> {
        {
            let mut slot = self.exchange.slot();
            slot.now_ms = slot.now_ms.max(now_ms);
            for (id, answer) in answers {
                if slot.sent.remove(&id).is_some() {
                    slot.answers.insert(id, answer);
                }
            }
        }
        let operation = self.operation.as_mut().ok_or("TASK_FINISHED")?;
        match operation
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(value) => {
                self.operation = None;
                Ok(Step::Done(value))
            }
            Poll::Pending => {
                let mut slot = self.exchange.slot();
                let requests = std::mem::take(&mut slot.unsent);
                if requests.is_empty() && slot.sent.is_empty() {
                    // Waiting on nothing the host can provide: it would never finish.
                    self.operation = None;
                    return Err("TASK_STALLED");
                }
                for request in &requests {
                    slot.sent.insert(request.id, ());
                }
                Ok(Step::Requests(requests))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_requests_go_out_together_and_answers_resume_the_operation() {
        let mut task = Task::new(|exchange: Exchange| async move {
            let a = exchange.request("GET", "https://a/1".into(), vec![], 10);
            let b = exchange.request("POST", "https://a/2".into(), vec![1, 2], 20);
            let (a, b) = (a.await, b.await);
            (a, b, exchange.now_ms())
        });
        // Both requests were registered before the first await: they go out together.
        let Step::Requests(first) = task.step(vec![], 5).unwrap() else {
            panic!("expected requests")
        };
        assert_eq!(
            first.iter().map(|r| r.url.as_str()).collect::<Vec<_>>(),
            ["https://a/1", "https://a/2"]
        );
        assert_eq!(first[1].body, vec![1, 2]);
        // One answer is not enough to finish; nothing new to send meanwhile.
        assert_eq!(
            task.step(vec![(first[0].id, Answer::Body(vec![9]))], 6)
                .unwrap(),
            Step::Requests(vec![])
        );
        let Step::Done((a, b, now)) = task
            .step(vec![(first[1].id, Answer::Status(503))], 7)
            .unwrap()
        else {
            panic!("expected completion")
        };
        assert_eq!((a, b, now), (Answer::Body(vec![9]), Answer::Status(503), 7));
        assert_eq!(task.step(vec![], 8).unwrap_err(), "TASK_FINISHED");
    }

    #[test]
    fn answers_for_unknown_ids_are_ignored_and_a_stalled_task_ends() {
        let mut task = Task::new(|exchange: Exchange| async move {
            exchange.request("GET", "u".into(), vec![], 1).await
        });
        let Step::Requests(r) = task.step(vec![(99, Answer::Unavailable)], 0).unwrap() else {
            panic!()
        };
        assert_eq!(r.len(), 1);
        // Still waiting on the real request: not stalled, nothing new to send.
        assert_eq!(
            task.step(vec![(99, Answer::Unavailable)], 0).unwrap(),
            Step::Requests(vec![])
        );
        assert_eq!(
            task.step(vec![(r[0].id, Answer::Unavailable)], 0).unwrap(),
            Step::Done(Answer::Unavailable)
        );
        let mut stalled = Task::new(|_: Exchange| std::future::pending::<()>());
        assert_eq!(stalled.step(vec![], 0).unwrap_err(), "TASK_STALLED");
    }
}
