//! Round metadata from the vote chain, bound to the authenticated config.
//!
//! The host fetches `GET {vote_server}/shielded-vote/v1/round/{round_id}`.
//! `zcash_voting` takes the server's dynamic fields (snapshot height and
//! roots) but always binds the election key from the signed config; a server
//! advertising a different key is refused rather than ignored.

use serde::Deserialize;
use zcash_voting::{config::ResolveVotingConfigOptions, ProposalRosterEntry, RoundBinding};

#[derive(Deserialize)]
struct Response {
    round: Round,
}

#[derive(Deserialize)]
struct Round {
    #[serde(with = "base64_bytes")]
    vote_round_id: Vec<u8>,
    snapshot_height: u64,
    #[serde(with = "base64_bytes")]
    nc_root: Vec<u8>,
    #[serde(with = "base64_bytes")]
    nullifier_imt_root: Vec<u8>,
    #[serde(with = "base64_bytes")]
    ea_pk: Vec<u8>,
    #[serde(default)]
    vote_end_time: u64,
    #[serde(default)]
    ceremony_phase_start: u64,
    #[serde(default)]
    status: u32,
    #[serde(default)]
    title: String,
    #[serde(default)]
    proposals: Vec<Proposal>,
}

// The vote server writes proto3 JSON, which leaves out zero values: proposal
// `id` 0, option `index` 0 (every proposal's first option) and empty strings.
// Defaulting them here gives the host every field its types promise.
#[derive(Deserialize, serde::Serialize)]
struct Proposal {
    #[serde(default)]
    id: u32,
    #[serde(default)]
    title: String,
    #[serde(default)]
    options: Vec<ProposalOption>,
}

#[derive(Deserialize, serde::Serialize)]
struct ProposalOption {
    #[serde(default)]
    index: u32,
    #[serde(default)]
    label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    description: String,
}

mod base64_bytes {
    use base64::Engine as _;
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Vec<u8>, D::Error> {
        let text = <String as serde::Deserialize>::deserialize(deserializer)?;
        base64::engine::general_purpose::STANDARD
            .decode(text)
            .map_err(serde::de::Error::custom)
    }
}

/// A round the wallet can take part in.
pub struct TrustedRound {
    pub params: zcash_voting::VotingRoundParams,
    pub roster: Vec<ProposalRosterEntry>,
    pub vote_end_time: u64,
    pub ceremony_phase_start: u64,
    pub status: u32,
}

/// Binds `round`, as the vote chain describes it, to the authenticated
/// `config` as round `round_id`.
fn bind(
    config: &zcash_voting::config::ResolvedVotingConfig,
    round_id: &str,
    round: &Round,
) -> Result<TrustedRound, String> {
    if hex::encode(&round.vote_round_id) != round_id {
        return Err("round response is for another round".into());
    }
    let signed = config
        .authenticated_rounds
        .iter()
        .find(|r| r.round_id == round_id)
        .ok_or("round is not authenticated by the voting config")?;
    if signed.ea_pk != round.ea_pk {
        return Err("vote server advertises an election key the config did not sign".into());
    }
    let params = config
        .trusted_voting_round_params(
            round_id.to_string(),
            round.snapshot_height,
            round.nc_root.clone(),
            round.nullifier_imt_root.clone(),
        )
        .map_err(|e| e.to_string())?;
    let roster = round
        .proposals
        .iter()
        .map(|p| ProposalRosterEntry {
            proposal_id: p.id,
            num_options: p.options.len() as u32,
        })
        .collect();
    Ok(TrustedRound {
        params,
        roster,
        vote_end_time: round.vote_end_time,
        ceremony_phase_start: round.ceremony_phase_start,
        status: round.status,
    })
}

fn resolved(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
) -> Result<crate::config::Resolved, String> {
    crate::config::resolve(
        source,
        static_bytes,
        dynamic_bytes,
        ResolveVotingConfigOptions::default(),
    )
}

fn response(round_json: &[u8]) -> Result<Round, String> {
    Ok(serde_json::from_slice::<Response>(round_json)
        .map_err(|e| format!("invalid round response: {e}"))?
        .round)
}

/// Binds the vote chain's `round_json` for `round_id` to the config
/// authenticated from `source` and its documents. Fails if the round is not
/// authenticated by the config, the response is for another round, or the
/// server's election key differs from the signed one.
pub fn trusted_round(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
    round_id: &str,
    round_json: &[u8],
) -> Result<TrustedRound, String> {
    let config = resolved(source, static_bytes, dynamic_bytes)?;
    bind(&config.0, round_id, &response(round_json)?)
}

/// The host's view of a bound round: round params, proposals (with their
/// option lists, for display), timing and status.
fn view(trusted: &TrustedRound, round: &Round) -> serde_json::Value {
    serde_json::json!({
        "roundParams": trusted.params,
        "title": round.title,
        "proposals": round.proposals,
        "voteEndTime": trusted.vote_end_time,
        "ceremonyPhaseStart": trusted.ceremony_phase_start,
        "status": trusted.status,
    })
}

/// The JSON view of [`trusted_round`] for the host.
pub fn trusted_round_json(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
    round_id: &str,
    round_json: &[u8],
) -> Result<String, String> {
    let config = resolved(source, static_bytes, dynamic_bytes)?;
    let round = response(round_json)?;
    let trusted = bind(&config.0, round_id, &round)?;
    Ok(view(&trusted, &round).to_string())
}

/// `SessionStatus` ACTIVE: the round takes ballots.
const ACTIVE: u32 = 1;

/// The rounds still open at `now_seconds` (Unix seconds) among the vote chain's
/// round list (`GET {vote_server}/shielded-vote/v1/rounds`, `{ "rounds": [...] }`, or
/// `/shielded-vote/v1/rounds/overview`, `{ "current_rounds": [...] }`),
/// as `[{ roundId, round }]` with `round` as [`trusted_round_json`] gives it.
///
/// Open is what the host would conclude from each round's own response: status
/// ACTIVE and its vote end (when it has one) still ahead. Only rounds the config
/// authenticates are kept, each bound to it like [`trusted_round`]; an entry the
/// config does not authenticate, or that fails to bind, is left out. Status and
/// end time are the vote server's own, unsigned (#300).
///
/// The list carries every round the chain has seen, so each entry is first read
/// only for its id, status and end time; the few that pass are decoded whole.
pub fn open_rounds_json(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
    list_json: &[u8],
    now_seconds: u64,
) -> Result<String, String> {
    // `rounds` from `/rounds`; `current_rounds` from `/rounds/overview`, which lists only the
    // rounds not yet finalized or failed (#348). Either shape, entry for entry the same.
    #[derive(Deserialize)]
    struct List<'a> {
        #[serde(borrow, default)]
        rounds: Vec<&'a serde_json::value::RawValue>,
        #[serde(borrow, default)]
        current_rounds: Vec<&'a serde_json::value::RawValue>,
    }
    #[derive(Deserialize)]
    struct Summary {
        #[serde(default)]
        status: u32,
        #[serde(default)]
        vote_end_time: u64,
    }
    let config = resolved(source, static_bytes, dynamic_bytes)?;
    let list: List =
        serde_json::from_slice(list_json).map_err(|e| format!("invalid round list: {e}"))?;
    let mut open = Vec::new();
    for entry in list.rounds.into_iter().chain(list.current_rounds) {
        // An entry this build cannot read is a round it could not take part in either.
        let Ok(summary) = serde_json::from_str::<Summary>(entry.get()) else {
            continue;
        };
        if summary.status != ACTIVE
            || (summary.vote_end_time > 0 && now_seconds >= summary.vote_end_time)
        {
            continue;
        }
        let Ok(round) = serde_json::from_str::<Round>(entry.get()) else {
            continue;
        };
        let round_id = hex::encode(&round.vote_round_id);
        if let Ok(trusted) = bind(&config.0, &round_id, &round) {
            open.push(serde_json::json!({ "roundId": round_id, "round": view(&trusted, &round) }));
        }
    }
    Ok(serde_json::Value::Array(open).to_string())
}

/// The round driver's binding: the authenticated roster and, when votes may
/// be cast, the app's hotkey secret.
pub fn binding(
    trusted: &TrustedRound,
    network: zcash_voting::Network,
    hotkey_secret: Option<&[u8]>,
) -> RoundBinding {
    RoundBinding {
        round_id: trusted.params.vote_round_id.clone(),
        network,
        proposals: trusted.roster.clone(),
        // Copied straight into memory that is zeroed when the binding drops (#300).
        hotkey_secret: hotkey_secret.map(|secret| zeroize::Zeroizing::new(secret.to_vec())),
    }
}

/// Registers `trusted`'s round in the voting database, idempotently, so
/// ballot intents and delegation state can refer to it. Call it once per
/// session before recording a ballot.
pub fn ensure(
    voting_db: &zcash_voting::prelude::VotingDb,
    network: zcash_voting::Network,
    trusted: &TrustedRound,
    round_name: &str,
) -> Result<(), String> {
    zcash_voting::delegate::ensure_round_context(
        voting_db,
        network,
        &trusted.params,
        round_name,
        None,
    )
    .map(|_| ())
    .map_err(crate::session::coded)
}
