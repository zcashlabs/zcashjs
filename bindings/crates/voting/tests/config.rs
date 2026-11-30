//! Round config authentication against Valar's staging documents
//! (valargroup/token-holder-voting-config at the commit in fixtures/SOURCE).
use serde_json::Value;
use zcashjs_bindings_voting::config::{resolve_dynamic, resolve_static};

const STATIC: &[u8] = include_bytes!("fixtures/stage-static-voting-config.json");
const DYNAMIC: &[u8] = include_bytes!("fixtures/stage-dynamic-voting-config.json");
const STATIC_SHA256: &str = "046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f";

fn source() -> String {
    format!("https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:{STATIC_SHA256}")
}

#[test]
fn static_config_is_pinned_and_names_its_mirrors() {
    let resolved: Value =
        serde_json::from_str(&resolve_static(&source(), STATIC).unwrap()).unwrap();
    let mirrors = resolved["dynamic_config_urls"].as_array().unwrap();
    assert!(!mirrors.is_empty());
    assert!(mirrors
        .iter()
        .all(|url| url.as_str().unwrap().starts_with("https://")));
    let wrong = source().replace(STATIC_SHA256, &"0".repeat(64));
    assert!(
        resolve_static(&wrong, STATIC).is_err(),
        "a checksum mismatch must fail"
    );
}

#[test]
fn dynamic_config_authenticates_signed_rounds() {
    let resolved: Value =
        serde_json::from_str(&resolve_dynamic(&source(), STATIC, DYNAMIC, None).unwrap()).unwrap();
    assert!(!resolved["vote_servers"].as_array().unwrap().is_empty());
    assert!(!resolved["pir_endpoints"].as_array().unwrap().is_empty());
    let rounds = resolved["authenticated_rounds"].as_array().unwrap();
    assert!(!rounds.is_empty());
    assert!(rounds
        .iter()
        .all(|round| round["ea_pk"].as_str().is_some_and(|key| !key.is_empty())));
}

#[test]
fn a_round_with_a_swapped_election_key_is_not_authenticated() {
    let mut document: Value = serde_json::from_slice(DYNAMIC).unwrap();
    let rounds = document["rounds"].as_object_mut().unwrap();
    let (round_id, other_id) = {
        let mut ids = rounds.keys();
        (ids.next().unwrap().clone(), ids.next().unwrap().clone())
    };
    let other_key = rounds[&other_id]["ea_pk"].clone();
    assert_ne!(rounds[&round_id]["ea_pk"], other_key);
    rounds.get_mut(&round_id).unwrap()["ea_pk"] = other_key;
    let tampered = serde_json::to_vec(&document).unwrap();
    let resolved: Value =
        serde_json::from_str(&resolve_dynamic(&source(), STATIC, &tampered, None).unwrap())
            .unwrap();
    let authenticated = resolved["authenticated_rounds"].as_array().unwrap();
    assert!(
        authenticated
            .iter()
            .all(|round| round["round_id"] != round_id.as_str()),
        "tampered round authenticated"
    );
    assert!(resolved["skipped_round_ids"]
        .as_array()
        .unwrap()
        .iter()
        .any(|id| id == round_id.as_str()));
    // Every other round still authenticates.
    let untampered: Value =
        serde_json::from_str(&resolve_dynamic(&source(), STATIC, DYNAMIC, None).unwrap()).unwrap();
    assert_eq!(
        authenticated.len() + 1,
        untampered["authenticated_rounds"].as_array().unwrap().len()
    );
}

#[test]
fn malformed_options_are_rejected() {
    assert!(resolve_dynamic(&source(), STATIC, DYNAMIC, Some("{not json")).is_err());
}
