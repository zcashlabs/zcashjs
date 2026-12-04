//! What a round run reports while it runs (#295), for a host that polls.
//!
//! The round driver reports each step it selects, its progress inside (proof
//! starting, proof progress, proof complete, signing, chain and share
//! outcomes), how it finished, and each plan it re-read. A run started with
//! progress on its channel keeps those events, as `zcash_voting`'s own wire
//! view ([`RoundDriveEventView`]) in JSON, until the host takes them with
//! [`take`]. Only runs whose host asked for progress keep any, and a channel
//! keeps at most [`KEPT`] events: past that the oldest are dropped, since a
//! host that stopped reading wants the latest state, not a backlog.

use std::{
    collections::{BTreeMap, VecDeque},
    sync::Mutex,
};

use zcash_voting::{
    prelude::{RoundDriveEvent, RoundDriveReporter},
    wire::RoundDriveEventView,
};

/// Events one channel keeps before dropping the oldest.
pub const KEPT: usize = 256;

#[derive(Default)]
struct Channel {
    events: VecDeque<String>,
    dropped: u32,
    ended: bool,
}

static CHANNELS: Mutex<BTreeMap<String, Channel>> = Mutex::new(BTreeMap::new());

fn channels() -> std::sync::MutexGuard<'static, BTreeMap<String, Channel>> {
    CHANNELS.lock().unwrap_or_else(|p| p.into_inner())
}

/// A reporter keeping a run's events on `channel` for the host.
pub struct Reporter {
    channel: String,
}

impl Reporter {
    /// Starts keeping events for `channel`.
    pub fn new(channel: impl Into<String>) -> Self {
        let channel = channel.into();
        channels().insert(channel.clone(), Channel::default());
        Self { channel }
    }

    /// Marks the run over (also when the reporter drops): the host takes what is
    /// left, and then the channel is gone.
    pub fn end(&self) {
        if let Some(channel) = channels().get_mut(&self.channel) {
            channel.ended = true;
        }
        crate::wake::notify(&self.channel);
    }
}

impl Drop for Reporter {
    fn drop(&mut self) {
        self.end();
    }
}

impl RoundDriveReporter for Reporter {
    fn report(&self, event: RoundDriveEvent) {
        let Ok(view) = RoundDriveEventView::try_from(event) else {
            return;
        };
        let Ok(json) = serde_json::to_string(&view) else {
            return;
        };
        if let Some(channel) = channels().get_mut(&self.channel) {
            if channel.events.len() >= KEPT {
                channel.events.pop_front();
                channel.dropped = channel.dropped.saturating_add(1);
            }
            channel.events.push_back(json);
        }
        // A host waiting on the channel takes the event now (#346).
        crate::wake::notify(&self.channel);
    }
}

/// Whether `channel` has something for [`take`]: events, a count of dropped ones, or its end.
pub fn has_events(channel: &str) -> bool {
    channels()
        .get(channel)
        .is_some_and(|kept| !kept.events.is_empty() || kept.dropped > 0 || kept.ended)
}

/// The events kept on `channel` since the last call, as a JSON object
/// `{ events: [RoundDriveEventView], dropped, ended }`, or `None` for a channel
/// that keeps none. Once the run has ended, this call takes the last of them
/// and forgets the channel.
pub fn take(channel: &str) -> Option<String> {
    let mut channels = channels();
    let kept = channels.get_mut(channel)?;
    let events = std::mem::take(&mut kept.events);
    let (dropped, ended) = (std::mem::take(&mut kept.dropped), kept.ended);
    if ended {
        channels.remove(channel);
    }
    Some(format!(
        "{{\"events\":[{}],\"dropped\":{dropped},\"ended\":{ended}}}",
        events.into_iter().collect::<Vec<_>>().join(",")
    ))
}

/// Forgets `channel` and whatever it keeps: for a run its host has detached from
/// (#366), whose events nobody will take.
pub fn forget(channel: &str) {
    channels().remove(channel);
}
