//! Building a round (#95): the parts of round creation that need no chain writes.
//!
//! Everything here uses `zcash_voting`'s own types: the snapshot anchor is derived
//! from the lightwalletd `TreeState` the same way the wallet checks a round's
//! `nc_root`, and attestations sign `zcash_voting::round_auth::RoundAuthPayloadV2`,
//! which the config verifier checks. The host fetches every document.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use ed25519_dalek::{Signer as _, SigningKey};
use zcash_voting::backend::zcash_client_backend::proto::service::TreeState;
use zcash_voting::{
    config::PirLayout,
    round_auth::{RoundAuthPayloadV2, ROUND_AUTH_VERSION_V2},
};

/// The anchor fields a round names for the snapshot `tree_state` describes, as JSON
/// `{height, snapshotBlockhash, ncRoot}` (hex). `ncRoot` is the Ironwood note
/// commitment tree root at that height.
pub fn anchor_from_tree_state(tree_state: &[u8]) -> Result<String, String> {
    let state =
        <TreeState as prost::Message>::decode(tree_state).map_err(|_| "INVALID_ARGUMENT")?;
    let tree = state.ironwood_tree().map_err(|_| "INVALID_ARGUMENT")?;
    let hash = hex::decode(&state.hash).map_err(|_| "INVALID_ARGUMENT")?;
    if hash.len() != 32 {
        return Err("INVALID_ARGUMENT".into());
    }
    Ok(serde_json::json!({
        "height": state.height,
        "snapshotBlockhash": state.hash,
        "ncRoot": hex::encode(tree.root().to_bytes()),
    })
    .to_string())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Layout {
    pir_depth: u32,
    tier0_layers: u32,
    tier1_layers: u32,
    poly_len: u32,
}

/// A dynamic-config round entry attesting `round_id` (hex) and `ea_pk` under the
/// advertised PIR `layout` (JSON `{pirDepth, tier0Layers, tier1Layers, polyLen}`),
/// signed with the ed25519 `secret` named `key_id` in the static config's
/// `trusted_keys`. Returns `{entry, publicKey}` (the entry as the dynamic config
/// carries it, the public key as base64 for a static config's `trusted_keys`).
pub fn attest_round(
    round_id: &str,
    ea_pk: &[u8],
    layout: &str,
    key_id: &str,
    secret: &[u8],
) -> Result<String, String> {
    let round: [u8; 32] = hex::decode(round_id)
        .ok()
        .filter(|_| {
            round_id.len() == 64
                && round_id
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or("INVALID_ARGUMENT")?;
    let ea_pk: [u8; 32] = ea_pk.try_into().map_err(|_| "INVALID_ARGUMENT")?;
    let secret: [u8; 32] = secret.try_into().map_err(|_| "INVALID_ARGUMENT")?;
    if key_id.is_empty() || key_id.len() > 128 {
        return Err("INVALID_ARGUMENT".into());
    }
    let layout: Layout = serde_json::from_str(layout).map_err(|_| "INVALID_ARGUMENT")?;
    let layout = PirLayout {
        pir_depth: layout.pir_depth,
        tier0_layers: layout.tier0_layers,
        tier1_layers: layout.tier1_layers,
        poly_len: layout.poly_len,
    };
    let key = SigningKey::from_bytes(&secret);
    let signature = key.sign(&RoundAuthPayloadV2::new(round, ea_pk, layout).to_bytes());
    Ok(serde_json::json!({
        "entry": {
            "auth_version": ROUND_AUTH_VERSION_V2,
            "ea_pk": BASE64.encode(ea_pk),
            "signatures": [{ "key_id": key_id, "alg": "ed25519", "sig": BASE64.encode(signature.to_bytes()) }],
        },
        "publicKey": BASE64.encode(key.verifying_key().to_bytes()),
    })
    .to_string())
}

/// SHA-256 (hex) of a round's encoded proposals, as `describeRound` encodes them. Kept in
/// the engine so the hash is the same on every platform, including Hermes, which has no
/// Web Crypto.
pub fn proposals_hash(encoded: &str) -> String {
    use sha2::Digest as _;
    hex::encode(sha2::Sha256::digest(encoded.as_bytes()))
}
