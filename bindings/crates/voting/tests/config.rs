//! Round config authentication against Valar's staging documents
//! (valargroup/token-holder-voting-config at the commit in fixtures/SOURCE).
use serde_json::Value;
use zcashjs_bindings_voting::config::{resolve_dynamic, resolve_static};

const STATIC: &[u8] = include_bytes!("fixtures/stage-static-voting-config.json");
const DYNAMIC: &[u8] = include_bytes!("fixtures/stage-dynamic-voting-config.json");
/// Two valid rounds and the live config's round 4ead7e7a..., whose id is not a
/// canonical Pallas field element (#160).
const NONCANONICAL: &[u8] =
    include_bytes!("fixtures/stage-dynamic-voting-config-noncanonical-round.json");
const NONCANONICAL_ID: &str = "4ead7e7a39a996e24101ed71bb16654cab987c17470bcfc5c50ec04eead08b91";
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
    let error = resolve_dynamic(&source(), STATIC, DYNAMIC, Some("{not json")).unwrap_err();
    assert!(error.starts_with("INVALID_ARGUMENT: "), "{error}");
}

fn resolved(dynamic: &[u8]) -> Value {
    serde_json::from_str(&resolve_dynamic(&source(), STATIC, dynamic, None).unwrap()).unwrap()
}

fn round_ids(resolved: &Value, field: &str) -> Vec<String> {
    resolved[field]
        .as_array()
        .unwrap()
        .iter()
        .map(|round| round["round_id"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn a_noncanonical_round_key_skips_only_that_round() {
    let resolved = resolved(NONCANONICAL);
    let document: Value = serde_json::from_slice(NONCANONICAL).unwrap();
    let valid: Vec<String> = document["rounds"]
        .as_object()
        .unwrap()
        .keys()
        .filter(|id| *id != NONCANONICAL_ID)
        .cloned()
        .collect();
    assert_eq!(valid.len(), 2);
    assert_eq!(round_ids(&resolved, "authenticated_rounds"), valid);
    let skipped = resolved["skipped_rounds"].as_array().unwrap();
    assert_eq!(skipped.len(), 1);
    assert_eq!(skipped[0]["round_id"], NONCANONICAL_ID);
    assert_eq!(skipped[0]["reason"], "malformed");
    assert!(skipped[0]["detail"].as_str().unwrap().contains("canonical"));
    assert_eq!(
        resolved["skipped_round_ids"],
        serde_json::json!([NONCANONICAL_ID])
    );
    // The fingerprint is the document's as fetched.
    use sha2::Digest;
    assert_eq!(
        resolved["dynamic_config_fingerprint"],
        hex::encode(sha2::Sha256::digest(NONCANONICAL))
    );
}

/// What the live staging config does (#348): an unauthenticated and a malformed
/// round in one document leave every other round authenticated, and are
/// reported, not fatal.
#[test]
fn an_unauthenticated_and_a_malformed_round_are_skipped_without_failing_the_others() {
    let baseline = resolved(DYNAMIC);
    let mut authenticated_before = round_ids(&baseline, "authenticated_rounds");
    assert!(authenticated_before.len() >= 2);
    let forged = authenticated_before[0].clone();
    let mut document: Value = serde_json::from_slice(DYNAMIC).unwrap();
    let noncanonical: Value = serde_json::from_slice(NONCANONICAL).unwrap();
    let rounds = document["rounds"].as_object_mut().unwrap();
    rounds.get_mut(&forged).unwrap()["ea_pk"] = rounds[&authenticated_before[1]]["ea_pk"].clone();
    rounds.insert(
        NONCANONICAL_ID.into(),
        noncanonical["rounds"][NONCANONICAL_ID].clone(),
    );
    let resolved = resolved(&serde_json::to_vec(&document).unwrap());
    // Every other round still authenticates.
    let mut authenticated = round_ids(&resolved, "authenticated_rounds");
    authenticated.sort();
    authenticated_before.retain(|id| *id != forged);
    authenticated_before.sort();
    assert_eq!(authenticated, authenticated_before);
    // Both are reported, with their reasons, beside what the fixture already skips.
    let reasons = |resolved: &Value| -> Vec<(String, String)> {
        let mut list: Vec<_> = resolved["skipped_rounds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                (
                    s["round_id"].as_str().unwrap().to_owned(),
                    s["reason"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        list.sort();
        list
    };
    let mut want = reasons(&baseline);
    want.push((forged, "unauthenticated".to_owned()));
    want.push((NONCANONICAL_ID.to_owned(), "malformed".to_owned()));
    want.sort();
    assert_eq!(reasons(&resolved), want);
}

#[test]
fn skipping_a_malformed_round_authenticates_nothing_new() {
    let mut document: Value = serde_json::from_slice(NONCANONICAL).unwrap();
    let rounds = document["rounds"].as_object_mut().unwrap();
    let ids: Vec<String> = rounds.keys().cloned().collect();
    let (forged, bad_base64) = (&ids[0], &ids[1]);
    // A well-formed round whose signature covers another election key, and a
    // round whose signature is not base64.
    rounds.get_mut(forged).unwrap()["ea_pk"] = rounds[bad_base64]["ea_pk"].clone();
    rounds.get_mut(bad_base64).unwrap()["signatures"][0]["sig"] = "not base64!".into();
    let resolved = resolved(&serde_json::to_vec(&document).unwrap());
    assert!(resolved["authenticated_rounds"]
        .as_array()
        .unwrap()
        .is_empty());
    let skipped = resolved["skipped_rounds"].as_array().unwrap();
    let reason = |id: &str| {
        skipped
            .iter()
            .find(|s| s["round_id"] == id)
            .map(|s| s["reason"].as_str().unwrap().to_owned())
    };
    assert_eq!(reason(forged).as_deref(), Some("unauthenticated"));
    assert_eq!(reason(bad_base64).as_deref(), Some("malformed"));
    assert_eq!(reason(NONCANONICAL_ID).as_deref(), Some("malformed"));
}

/// Each unauthenticated round says why, as far as its entry shows (#348): Valar's
/// staging config leaves out hundreds of legacy auth_version 1 entries.
#[test]
fn an_unauthenticated_round_says_why() {
    let mut document: Value = serde_json::from_slice(DYNAMIC).unwrap();
    let rounds = document["rounds"].as_object_mut().unwrap();
    let ids: Vec<String> = rounds.keys().take(4).cloned().collect();
    rounds.get_mut(&ids[0]).unwrap()["auth_version"] = 1.into();
    rounds.get_mut(&ids[1]).unwrap()["signatures"][0]["key_id"] = "nobody".into();
    rounds.get_mut(&ids[2]).unwrap()["signatures"] = serde_json::json!([]);
    let other_key = rounds[&ids[0]]["ea_pk"].clone();
    rounds.get_mut(&ids[3]).unwrap()["ea_pk"] = other_key;
    let resolved = resolved(&serde_json::to_vec(&document).unwrap());
    let skipped = resolved["skipped_rounds"].as_array().unwrap();
    let detail = |id: &str| {
        let round = skipped.iter().find(|s| s["round_id"] == id).unwrap();
        assert_eq!(round["reason"], "unauthenticated");
        round["detail"].as_str().unwrap().to_owned()
    };
    assert!(
        detail(&ids[0]).starts_with("auth_version 1: "),
        "{}",
        detail(&ids[0])
    );
    assert_eq!(
        detail(&ids[1]),
        "signed only by keys the static config does not trust: nobody"
    );
    assert_eq!(detail(&ids[2]), "no signatures");
    assert!(detail(&ids[3]).starts_with("no trusted key's signature verifies"));
}

#[test]
fn a_malformed_document_fails_as_config_invalid() {
    let mut wrong_version: Value = serde_json::from_slice(NONCANONICAL).unwrap();
    wrong_version["config_version"] = 2.into();
    let mut rounds_not_a_map: Value = serde_json::from_slice(DYNAMIC).unwrap();
    rounds_not_a_map["rounds"] = serde_json::json!([]);
    for document in [
        b"not json".to_vec(),
        b"{}".to_vec(),
        serde_json::to_vec(&wrong_version).unwrap(),
        serde_json::to_vec(&rounds_not_a_map).unwrap(),
    ] {
        let error = resolve_dynamic(&source(), STATIC, &document, None).unwrap_err();
        assert!(error.starts_with("CONFIG_INVALID: "), "{error}");
    }
    let wrong_pin = source().replace(STATIC_SHA256, &"0".repeat(64));
    let error = resolve_dynamic(&wrong_pin, STATIC, DYNAMIC, None).unwrap_err();
    assert!(error.starts_with("CONFIG_INVALID: "), "{error}");
}

/// Drift check against Valar's live staging config (#160), run on a schedule by
/// `.github/workflows/voting-live-config.yml`: `LIVE_DYNAMIC_CONFIG` names the
/// fetched dynamic config, resolved against the pinned static config.
#[test]
#[ignore = "needs LIVE_DYNAMIC_CONFIG, a fetched copy of the live config"]
fn live_staging_config_resolves() {
    let path = std::env::var("LIVE_DYNAMIC_CONFIG").expect("LIVE_DYNAMIC_CONFIG");
    let live = std::fs::read(path).unwrap();
    let resolved = resolved(&live);
    let authenticated = resolved["authenticated_rounds"].as_array().unwrap().len();
    let skipped = resolved["skipped_rounds"].as_array().unwrap();
    println!(
        "{authenticated} rounds authenticated, {} skipped",
        skipped.len()
    );
    // Why, counted (#348): the reason and its detail, without the round-specific part.
    let mut why = std::collections::BTreeMap::<String, usize>::new();
    for round in skipped {
        let detail = round["detail"].as_str().unwrap_or("");
        let detail = detail.split(':').next().unwrap_or("");
        *why.entry(format!("{} ({detail})", round["reason"].as_str().unwrap()))
            .or_default() += 1;
    }
    for (reason, count) in &why {
        println!("{count} skipped: {reason}");
    }
    for round in skipped {
        println!("skipped {round}");
    }
    assert!(authenticated > 0, "the live config authenticates no rounds");
}
