//! Round building (#95): anchors and attestations, checked against zcash_voting's own
//! verification and the staging vote chain's recorded round.
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use zcashjs_bindings_voting::builder::{anchor_from_tree_state, attest_round};
use zcashjs_bindings_voting::config::resolve_dynamic;

const STATIC: &[u8] = include_bytes!("fixtures/stage-static-voting-config.json");
const DYNAMIC: &[u8] = include_bytes!("fixtures/stage-dynamic-voting-config.json");
const ROUND: &[u8] = include_bytes!("fixtures/stage-round.json");
/// lightwalletd's TreeState at the staging round's snapshot height (testnet 4,245,460).
const SNAPSHOT_TREE: &[u8] = include_bytes!("fixtures/stage-snapshot-tree-state.bin");

#[test]
fn anchor_matches_the_round_the_vote_chain_recorded() {
    let round: Value = serde_json::from_slice(ROUND).unwrap();
    let anchor: Value =
        serde_json::from_str(&anchor_from_tree_state(SNAPSHOT_TREE).unwrap()).unwrap();
    assert_eq!(anchor["height"], round["round"]["snapshot_height"]);
    let recorded = BASE64
        .decode(round["round"]["nc_root"].as_str().unwrap())
        .unwrap();
    assert_eq!(
        anchor["ncRoot"],
        hex::encode(recorded),
        "nc_root derived as the wallet derives it"
    );
    assert_eq!(anchor["snapshotBlockhash"].as_str().unwrap().len(), 64);
    assert_eq!(
        anchor_from_tree_state(b"not a tree state").unwrap_err(),
        "INVALID_ARGUMENT"
    );
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    hex::encode(sha2::Sha256::digest(bytes))
}

#[test]
fn attestations_authenticate_under_zcash_votings_verifier() {
    let secret = [42u8; 32];
    let mut dynamic: Value = serde_json::from_slice(DYNAMIC).unwrap();
    let layout = &dynamic["pir_layout"];
    let layout = json!({
        "pirDepth": layout["pir_depth"], "tier0Layers": layout["tier0_layers"],
        "tier1Layers": layout["tier1_layers"], "polyLen": layout["poly_len"],
    })
    .to_string();
    // A real round id: ids are canonical Pallas field elements.
    let round: Value = serde_json::from_slice(ROUND).unwrap();
    let round_id = hex::encode(
        BASE64
            .decode(round["round"]["vote_round_id"].as_str().unwrap())
            .unwrap(),
    );
    let attested: Value = serde_json::from_str(
        &attest_round(&round_id, &[7u8; 32], &layout, "builder-test", &secret).unwrap(),
    )
    .unwrap();
    // A self-run deployment: a static config trusting the builder's key.
    let mut static_config: Value = serde_json::from_slice(STATIC).unwrap();
    static_config["trusted_keys"] = json!([{ "key_id": "builder-test", "alg": "ed25519",
        "pubkey": attested["publicKey"], "notes": null }]);
    let static_bytes = serde_json::to_vec(&static_config).unwrap();
    let source = format!(
        "https://example.invalid/static.json?checksum=sha256:{}",
        sha256_hex(&static_bytes)
    );
    dynamic["rounds"] = json!({ round_id.clone(): attested["entry"] });
    let resolved: Value = serde_json::from_str(
        &resolve_dynamic(
            &source,
            &static_bytes,
            &serde_json::to_vec(&dynamic).unwrap(),
            None,
        )
        .unwrap(),
    )
    .unwrap();
    let rounds = resolved["authenticated_rounds"].as_array().unwrap();
    assert_eq!(rounds.len(), 1);
    assert_eq!(rounds[0]["round_id"], round_id.as_str());

    // Signed for another layout, or by another key, it does not authenticate.
    let mut other: Value = serde_json::from_str(&layout).unwrap();
    other["pirDepth"] = json!(other["pirDepth"].as_u64().unwrap() + 1);
    let other_layout = other.to_string();
    for entry in [
        serde_json::from_str::<Value>(
            &attest_round(
                &round_id,
                &[7u8; 32],
                &other_layout,
                "builder-test",
                &secret,
            )
            .unwrap(),
        )
        .unwrap()["entry"]
            .clone(),
        serde_json::from_str::<Value>(
            &attest_round(&round_id, &[7u8; 32], &layout, "builder-test", &[43u8; 32]).unwrap(),
        )
        .unwrap()["entry"]
            .clone(),
    ] {
        assert_ne!(entry, attested["entry"]);
        dynamic["rounds"] = json!({ round_id.clone(): entry });
        let resolved: Value = serde_json::from_str(
            &resolve_dynamic(
                &source,
                &static_bytes,
                &serde_json::to_vec(&dynamic).unwrap(),
                None,
            )
            .unwrap(),
        )
        .unwrap();
        assert!(resolved["authenticated_rounds"]
            .as_array()
            .unwrap()
            .is_empty());
    }
    for bad in [("zz", &[7u8; 32][..]), (round_id.as_str(), &[7u8; 31][..])] {
        assert_eq!(
            attest_round(bad.0, bad.1, &layout, "k", &secret).unwrap_err(),
            "INVALID_ARGUMENT"
        );
    }
}
