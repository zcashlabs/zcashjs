//! Round configuration (draft ZIP 1244), sans IO: the host fetches the documents
//! and these functions authenticate them. Inputs and outputs are JSON so each
//! front-end (WebAssembly, native) passes them through unchanged.

use zcash_voting::config::{
    resolve_dynamic_voting_config, resolve_static_voting_config, ResolveVotingConfigOptions,
};

/// Authenticates the static config fetched from `source`'s URL, checking its
/// `checksum=sha256:` pin when present, and returns the resolved static config
/// as JSON. Its `dynamic_config_urls` are the mirrors the host fetches next.
pub fn resolve_static(source: &str, static_bytes: &[u8]) -> Result<String, String> {
    let resolved = resolve_static_voting_config(source, static_bytes).map_err(|e| e.to_string())?;
    serde_json::to_string(&resolved).map_err(|e| e.to_string())
}

/// Authenticates a dynamic config document and returns the resolved config as
/// JSON: vote servers, PIR endpoints and layout, and the rounds whose `ea_pk`
/// the static config's trusted keys signed (`authenticated_rounds`; rounds that
/// fail are listed in `skipped_round_ids`).
///
/// The static config is re-authenticated from `source` and its bytes on every
/// call rather than trusted from an earlier result, so nothing the host stores
/// between calls can widen trust. `options` is a JSON `ResolveVotingConfigOptions`
/// (wallet capabilities); `None` uses the defaults.
pub fn resolve_dynamic(
    source: &str,
    static_bytes: &[u8],
    dynamic_bytes: &[u8],
    options: Option<&str>,
) -> Result<String, String> {
    let resolved_static =
        resolve_static_voting_config(source, static_bytes).map_err(|e| e.to_string())?;
    let options: ResolveVotingConfigOptions = match options {
        Some(json) => serde_json::from_str(json).map_err(|e| format!("invalid options: {e}"))?,
        None => ResolveVotingConfigOptions::default(),
    };
    let resolved = resolve_dynamic_voting_config(resolved_static, dynamic_bytes, options)
        .map_err(|e| e.to_string())?;
    serde_json::to_string(&resolved).map_err(|e| e.to_string())
}
