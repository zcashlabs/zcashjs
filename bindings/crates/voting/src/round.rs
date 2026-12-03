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
    let (config, _) = crate::config::resolve(
        source,
        static_bytes,
        dynamic_bytes,
        ResolveVotingConfigOptions::default(),
    )?;
    let round = serde_json::from_slice::<Response>(round_json)
        .map_err(|e| format!("invalid round response: {e}"))?
        .round;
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
            round.nc_root,
            round.nullifier_imt_root,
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

/// The JSON view of [`trusted_round`] for the host: round params, proposals
/// (with their option lists, for display), timing and status.
pub fn trusted_round_json(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
    round_id: &str,
    round_json: &[u8],
) -> Result<String, String> {
    let trusted = trusted_round(source, static_bytes, dynamic_bytes, round_id, round_json)?;
    let proposals: serde_json::Value = serde_json::from_slice::<Response>(round_json)
        .map(|r| serde_json::to_value(&r.round.proposals).unwrap_or_default())
        .unwrap_or_default();
    let title = serde_json::from_slice::<Response>(round_json)
        .map(|r| r.round.title)
        .unwrap_or_default();
    Ok(serde_json::json!({
        "roundParams": trusted.params,
        "title": title,
        "proposals": proposals,
        "voteEndTime": trusted.vote_end_time,
        "ceremonyPhaseStart": trusted.ceremony_phase_start,
        "status": trusted.status,
    })
    .to_string())
}

/// The round driver's binding: the authenticated roster and, when votes may
/// be cast, the app's hotkey secret.
pub fn binding(
    trusted: &TrustedRound,
    network: zcash_voting::Network,
    hotkey_secret: Option<Vec<u8>>,
) -> RoundBinding {
    RoundBinding {
        round_id: trusted.params.vote_round_id.clone(),
        network,
        proposals: trusted.roster.clone(),
        hotkey_secret: hotkey_secret.map(zeroize::Zeroizing::new),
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
    .map_err(|e| e.to_string())
}
