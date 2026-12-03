//! Round configuration (draft ZIP 1244), sans IO: the host fetches the documents
//! and these functions authenticate them. Inputs and outputs are JSON so each
//! front-end (WebAssembly, native) passes them through unchanged.
//!
//! Errors are `CODE: detail` strings: `CONFIG_INVALID` for a document that cannot
//! be used at all (malformed, or a static config that fails its checksum pin),
//! `PROTOCOL_MISMATCH` for one advertising versions this wallet does not support.

use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use zcash_voting::config::{
    resolve_dynamic_voting_config, resolve_static_voting_config, ResolveVotingConfigOptions,
    ResolvedVotingConfig, VotingConfigError,
};

fn coded(error: VotingConfigError) -> String {
    match error {
        VotingConfigError::UnsupportedVersion { .. } => format!("PROTOCOL_MISMATCH: {error}"),
        _ => format!("CONFIG_INVALID: {error}"),
    }
}

/// Authenticates the static config fetched from `source`'s URL, checking its
/// `checksum=sha256:` pin when present, and returns the resolved static config
/// as JSON. Its `dynamic_config_urls` are the mirrors the host fetches next.
pub fn resolve_static(source: &str, static_bytes: &[u8]) -> Result<String, String> {
    let resolved = resolve_static_voting_config(source, static_bytes).map_err(coded)?;
    serde_json::to_string(&resolved).map_err(|e| e.to_string())
}

/// A round of the dynamic config that is not in `authenticated_rounds`, and why.
#[derive(Clone, Debug, Serialize)]
pub struct SkippedRound {
    pub round_id: String,
    /// `malformed`: the entry or its key does not decode. `unauthenticated`: it
    /// decodes, but no trusted key's signature covers it.
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Authenticates a dynamic config document against the static config from
/// `source`, re-authenticated from its bytes on every call rather than trusted
/// from an earlier result, so nothing the host stores between calls can widen
/// trust. Returns the resolved config and the rounds it leaves out.
///
/// A malformed round entry does not reject the document (#160): it is left out
/// and reported, and the rest resolve as they would without it. Leaving an entry
/// out only removes a round; every round that remains is authenticated by
/// `zcash_voting` itself against the trusted keys.
pub fn resolve(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
    options: ResolveVotingConfigOptions,
) -> Result<(ResolvedVotingConfig, Vec<SkippedRound>), String> {
    let resolved_static = resolve_static_voting_config(source, static_bytes).map_err(coded)?;
    let resolve = |bytes: &[u8]| {
        resolve_dynamic_voting_config(resolved_static.clone(), bytes, options.clone())
    };
    let (mut config, mut skipped) = match resolve(dynamic_bytes) {
        Ok(config) => (config, Vec::new()),
        Err(error) => {
            without_malformed_rounds(dynamic_bytes, &resolve).ok_or_else(|| coded(error))?
        }
    };
    if !skipped.is_empty() {
        // The fingerprint names the document as fetched, not the filtered copy.
        config.dynamic_config_fingerprint = hex::encode(Sha256::digest(dynamic_bytes));
    }
    skipped.extend(config.skipped_round_ids.iter().map(|id| SkippedRound {
        round_id: id.clone(),
        reason: "unauthenticated",
        detail: None,
    }));
    config.skipped_round_ids = skipped.iter().map(|s| s.round_id.clone()).collect();
    Ok((config, skipped))
}

/// Resolves the document without the round entries that fail to decode, or
/// `None` if it fails even with no rounds (the whole document is malformed) or
/// no entry is to blame. Each entry is tried alone in an otherwise unchanged
/// copy of the document, so `zcash_voting`'s own decoder decides what is
/// malformed.
fn without_malformed_rounds(
    dynamic_bytes: &[u8],
    resolve: &dyn Fn(&[u8]) -> Result<ResolvedVotingConfig, VotingConfigError>,
) -> Option<(ResolvedVotingConfig, Vec<SkippedRound>)> {
    let mut document: Value = serde_json::from_slice(dynamic_bytes).ok()?;
    let rounds = std::mem::take(document.get_mut("rounds")?.as_object_mut()?);
    let mut with_rounds = |rounds: Map<String, Value>| {
        document["rounds"] = Value::Object(rounds);
        serde_json::to_vec(&document).ok()
    };
    resolve(&with_rounds(Map::new())?).ok()?;
    let (mut kept, mut skipped) = (Map::new(), Vec::new());
    for (round_id, entry) in rounds {
        let alone = Map::from_iter([(round_id.clone(), entry.clone())]);
        match resolve(&with_rounds(alone)?) {
            Ok(_) => {
                kept.insert(round_id, entry);
            }
            Err(error) => skipped.push(SkippedRound {
                round_id,
                reason: "malformed",
                detail: Some(error.to_string()),
            }),
        }
    }
    if skipped.is_empty() {
        return None;
    }
    Some((resolve(&with_rounds(kept)?).ok()?, skipped))
}

/// [`resolve`] as JSON: the resolved config (vote servers, PIR endpoints and
/// layout, and `authenticated_rounds`, the rounds whose `ea_pk` the static
/// config's trusted keys signed) plus `skipped_rounds`, `[{ round_id, reason,
/// detail? }]` for every round left out (also listed in `skipped_round_ids`).
/// `options` is a JSON `ResolveVotingConfigOptions` (wallet capabilities);
/// `None` uses the defaults.
pub fn resolve_dynamic(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
    options: Option<&str>,
) -> Result<String, String> {
    let options: ResolveVotingConfigOptions = match options {
        Some(json) => serde_json::from_str(json)
            .map_err(|e| format!("INVALID_ARGUMENT: invalid options: {e}"))?,
        None => ResolveVotingConfigOptions::default(),
    };
    let (config, skipped) = resolve(source, static_bytes, dynamic_bytes, options)?;
    let mut json = serde_json::to_value(&config).map_err(|e| e.to_string())?;
    json["skipped_rounds"] = serde_json::to_value(&skipped).map_err(|e| e.to_string())?;
    serde_json::to_string(&json).map_err(|e| e.to_string())
}
