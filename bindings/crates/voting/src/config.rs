//! Round configuration (draft ZIP 1244), sans IO: the host fetches the documents
//! and these functions authenticate them. Inputs and outputs are JSON so each
//! front-end (WebAssembly, native) passes them through unchanged.
//!
//! Errors are `CODE: detail` strings: `CONFIG_INVALID` for a document that cannot
//! be used at all (malformed, or a static config that fails its checksum pin),
//! `PROTOCOL_MISMATCH` for one advertising versions this wallet does not support.

use std::sync::{Arc, Mutex};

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
    /// decodes, but no trusted key's signature covers it; `detail` says why, as far as
    /// the entry shows (#348).
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// A resolved config and the rounds it leaves out.
pub type Resolved = Arc<(ResolvedVotingConfig, Vec<SkippedRound>)>;

/// Configs this engine authenticated, by the digest of exactly what was
/// authenticated: the source, both documents and the options (#298). Bounded,
/// so it never holds more than a handful of documents.
static RESOLVED: Mutex<Vec<([u8; 32], Resolved)>> = Mutex::new(Vec::new());
const RESOLVED_KEPT: usize = 4;

fn digest(source: &str, static_bytes: &[u8], dynamic_bytes: &[u8], options: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    // Length-prefixed, so no two inputs share a digest by moving bytes between fields.
    for part in [
        source.as_bytes(),
        static_bytes,
        dynamic_bytes,
        options.as_bytes(),
    ] {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    hash.finalize().into()
}

/// Authenticates a dynamic config document against the static config from
/// `source`, and returns the resolved config and the rounds it leaves out.
///
/// The host passes the documents' bytes on every call, and they are checked
/// against these bytes, never against anything the host stored: the engine
/// reuses its own earlier verification of exactly the same bytes (by SHA-256
/// of every input), so nothing the host keeps between calls can widen trust,
/// and a host calling once per round does not pay for verifying the whole
/// config each time (#298).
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
) -> Result<Resolved, String> {
    let key = digest(
        source,
        static_bytes,
        dynamic_bytes,
        &serde_json::to_string(&options).map_err(|e| e.to_string())?,
    );
    let cache = || RESOLVED.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((_, resolved)) = cache().iter().find(|(k, _)| *k == key) {
        return Ok(Arc::clone(resolved));
    }
    // Resolved outside the lock: two first calls may both verify, never block each other.
    let resolved = Arc::new(verify(source, static_bytes, dynamic_bytes, options)?);
    let mut cache = cache();
    if !cache.iter().any(|(k, _)| *k == key) {
        if cache.len() >= RESOLVED_KEPT {
            cache.remove(0);
        }
        cache.push((key, Arc::clone(&resolved)));
    }
    Ok(resolved)
}

fn verify(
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
    let explain = Unauthenticated::new(static_bytes, dynamic_bytes);
    skipped.extend(config.skipped_round_ids.iter().map(|id| SkippedRound {
        round_id: id.clone(),
        reason: "unauthenticated",
        detail: Some(explain.detail(id)),
    }));
    config.skipped_round_ids = skipped.iter().map(|s| s.round_id.clone()).collect();
    Ok((config, skipped))
}

/// Why `zcash_voting` left a round out as unauthenticated (#348), from what its entry
/// shows, so whoever runs the config can tell a legacy attestation from a key the
/// static config does not trust. `zcash_voting` itself only reports the round ids.
struct Unauthenticated {
    rounds: Map<String, Value>,
    trusted: Vec<String>,
}

impl Unauthenticated {
    fn new(static_bytes: &[u8], dynamic_bytes: &[u8]) -> Self {
        let parse = |bytes: &[u8]| serde_json::from_slice::<Value>(bytes).unwrap_or_default();
        let trusted = parse(static_bytes)["trusted_keys"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|key| key["key_id"].as_str().map(str::to_owned))
            .collect();
        let rounds = match parse(dynamic_bytes)["rounds"].take() {
            Value::Object(rounds) => rounds,
            _ => Map::new(),
        };
        Self { rounds, trusted }
    }

    fn detail(&self, round_id: &str) -> String {
        let Some(entry) = self.rounds.get(round_id) else {
            return "no trusted key's signature verifies".into();
        };
        match entry["auth_version"].as_u64() {
            Some(2) => {}
            Some(version) => {
                return format!(
                    "auth_version {version}: only auth_version 2 attestations, which bind the \
                     round to the PIR layout, are accepted"
                );
            }
            None => return "no auth_version".into(),
        }
        let keys: Vec<&str> = entry["signatures"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|signature| signature["key_id"].as_str())
            .collect();
        if keys.is_empty() {
            "no signatures".into()
        } else if !keys.iter().any(|key| self.trusted.iter().any(|t| t == key)) {
            format!(
                "signed only by keys the static config does not trust: {}",
                keys.join(", ")
            )
        } else {
            "no trusted key's signature verifies for this round id, election key and PIR layout"
                .into()
        }
    }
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
    let resolved = resolve(source, static_bytes, dynamic_bytes, options)?;
    let mut json = serde_json::to_value(&resolved.0).map_err(|e| e.to_string())?;
    json["skipped_rounds"] = serde_json::to_value(&resolved.1).map_err(|e| e.to_string())?;
    serde_json::to_string(&json).map_err(|e| e.to_string())
}
