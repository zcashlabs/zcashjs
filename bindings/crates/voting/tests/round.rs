//! Vote-chain round metadata bound to the signed config, against Valar's
//! staging config and a staging round response (fixtures/SOURCE).
use base64::Engine as _;
use serde_json::Value;
use zcashjs_bindings_voting::round::{open_rounds_json, trusted_round, trusted_round_json};

const STATIC: &[u8] = include_bytes!("fixtures/stage-static-voting-config.json");
const DYNAMIC: &[u8] = include_bytes!("fixtures/stage-dynamic-voting-config.json");
const ROUND: &[u8] = include_bytes!("fixtures/stage-round.json");
const SOURCE: &str = "https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f";

fn round_id() -> String {
    let round: Value = serde_json::from_slice(ROUND).unwrap();
    hex::encode(
        base64::engine::general_purpose::STANDARD
            .decode(round["round"]["vote_round_id"].as_str().unwrap())
            .unwrap(),
    )
}

fn with_round(edit: impl FnOnce(&mut Value)) -> Vec<u8> {
    let mut round: Value = serde_json::from_slice(ROUND).unwrap();
    edit(&mut round["round"]);
    serde_json::to_vec(&round).unwrap()
}

#[test]
fn a_signed_round_binds_the_servers_snapshot_to_the_configs_election_key() {
    let trusted = trusted_round(SOURCE, STATIC, DYNAMIC, &round_id(), ROUND).unwrap();
    let response: Value = serde_json::from_slice(ROUND).unwrap();
    assert_eq!(trusted.params.vote_round_id, round_id());
    assert_eq!(
        trusted.params.snapshot_height,
        response["round"]["snapshot_height"].as_u64().unwrap()
    );
    let config: Value = serde_json::from_str(
        &zcashjs_bindings_voting::config::resolve_dynamic(SOURCE, STATIC, DYNAMIC, None).unwrap(),
    )
    .unwrap();
    let signed = config["authenticated_rounds"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["round_id"] == round_id().as_str())
        .unwrap();
    assert_eq!(
        base64::engine::general_purpose::STANDARD.encode(&trusted.params.ea_pk),
        signed["ea_pk"].as_str().unwrap()
    );
    let proposals = response["round"]["proposals"].as_array().unwrap();
    assert_eq!(trusted.roster.len(), proposals.len());
    for (entry, proposal) in trusted.roster.iter().zip(proposals) {
        assert_eq!(
            (entry.proposal_id as u64, entry.num_options as usize),
            (
                proposal["id"].as_u64().unwrap(),
                proposal["options"].as_array().unwrap().len()
            )
        );
    }
    let view: Value = serde_json::from_str(
        &trusted_round_json(SOURCE, STATIC, DYNAMIC, &round_id(), ROUND).unwrap(),
    )
    .unwrap();
    assert_eq!(view["proposals"].as_array().unwrap().len(), proposals.len());
}

#[test]
fn a_server_cannot_substitute_the_election_key() {
    let swapped = with_round(|r| {
        r["ea_pk"] = base64::engine::general_purpose::STANDARD
            .encode([7u8; 32])
            .into()
    });
    let error = trusted_round(SOURCE, STATIC, DYNAMIC, &round_id(), &swapped)
        .err()
        .unwrap();
    assert!(error.contains("election key"), "{error}");
}

#[test]
fn a_response_for_another_round_or_an_unsigned_round_is_refused() {
    let other = round_id().replace(&round_id()[..2], "00");
    assert!(trusted_round(SOURCE, STATIC, DYNAMIC, &other, ROUND)
        .err()
        .unwrap()
        .contains("another round"));
    // The same response relabelled as a round the config never signed.
    let unsigned_id = "01".repeat(32);
    let relabelled = with_round(|r| {
        r["vote_round_id"] = base64::engine::general_purpose::STANDARD
            .encode(hex::decode(&unsigned_id).unwrap())
            .into()
    });
    assert!(
        trusted_round(SOURCE, STATIC, DYNAMIC, &unsigned_id, &relabelled)
            .err()
            .unwrap()
            .contains("not authenticated")
    );
}

#[test]
fn proto3_omitted_zero_values_are_filled_in() {
    // The vote server writes proto3 JSON: the staging fixture's first option of
    // every proposal has no `index`. Here proposal 1 also arrives as id 0 (left
    // out) and the round's status 0 is left out too.
    let first_option =
        &serde_json::from_slice::<Value>(ROUND).unwrap()["round"]["proposals"][0]["options"][0];
    assert!(first_option.get("index").is_none(), "{first_option}");
    let zeroed = with_round(|r| {
        r["proposals"][0].as_object_mut().unwrap().remove("id");
        r.as_object_mut().unwrap().remove("status");
    });
    let view: Value = serde_json::from_str(
        &trusted_round_json(SOURCE, STATIC, DYNAMIC, &round_id(), &zeroed).unwrap(),
    )
    .unwrap();
    assert_eq!(view["status"], 0);
    let proposals = view["proposals"].as_array().unwrap();
    assert_eq!(proposals[0]["id"], 0);
    for proposal in proposals {
        assert!(
            proposal["id"].is_u64() && proposal["title"].is_string(),
            "{proposal}"
        );
        let options = proposal["options"].as_array().unwrap();
        assert_eq!(options[0]["index"], 0, "{proposal}");
        for (position, option) in options.iter().enumerate() {
            assert_eq!(option["index"], position as u64, "{proposal}");
            assert!(option["label"].is_string(), "{proposal}");
        }
    }
}

/// The vote chain's round list (`/shielded-vote/v1/rounds`) with `entries`.
fn round_list(entries: Vec<Value>) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({ "rounds": entries })).unwrap()
}

fn listed(edit: impl FnOnce(&mut Value)) -> Value {
    let mut round: Value = serde_json::from_slice::<Value>(ROUND).unwrap()["round"].clone();
    edit(&mut round);
    round
}

#[test]
fn open_rounds_keeps_the_active_signed_rounds_from_the_chains_list() {
    const NOW: u64 = 2_000_000_000;
    let open = |r: &mut Value| {
        r["status"] = 1.into();
        r["vote_end_time"] = (NOW + 60).into();
    };
    let unsigned = base64::engine::general_purpose::STANDARD.encode([1u8; 32]);
    let list = round_list(vec![
        listed(|r| r["status"] = 3.into()), // tallied
        listed(|r| {
            open(r);
            r["vote_end_time"] = NOW.into()
        }), // ended at NOW
        listed(|r| {
            open(r);
            r["vote_round_id"] = unsigned.clone().into()
        }), // not in the config
        listed(|r| {
            open(r);
            r["ea_pk"] = base64::engine::general_purpose::STANDARD
                .encode([7u8; 32])
                .into()
        }),
        serde_json::json!({ "status": 1, "vote_round_id": "not base64" }), // unreadable
        listed(open),
    ]);
    let rounds: Value =
        serde_json::from_str(&open_rounds_json(SOURCE, STATIC, DYNAMIC, &list, NOW).unwrap())
            .unwrap();
    let rounds = rounds.as_array().unwrap();
    assert_eq!(rounds.len(), 1, "{rounds:?}");
    assert_eq!(rounds[0]["roundId"], round_id().as_str());
    // The same view round() gives for the round's own response.
    let single = serde_json::to_vec(&serde_json::json!({ "round": listed(open) })).unwrap();
    let view: Value = serde_json::from_str(
        &trusted_round_json(SOURCE, STATIC, DYNAMIC, &round_id(), &single).unwrap(),
    )
    .unwrap();
    assert_eq!(rounds[0]["round"], view);
    // No end time: open while ACTIVE.
    let endless = round_list(vec![listed(|r| {
        r["status"] = 1.into();
        r.as_object_mut().unwrap().remove("vote_end_time");
    })]);
    let rounds: Value =
        serde_json::from_str(&open_rounds_json(SOURCE, STATIC, DYNAMIC, &endless, NOW).unwrap())
            .unwrap();
    assert_eq!(rounds.as_array().unwrap().len(), 1);
    // proto3 JSON leaves an empty list out.
    assert_eq!(
        open_rounds_json(SOURCE, STATIC, DYNAMIC, b"{}", NOW).unwrap(),
        "[]"
    );
    assert!(open_rounds_json(SOURCE, STATIC, DYNAMIC, b"<html>", NOW).is_err());
    // The vote server's overview (#348): only the rounds not yet finalized, as `current_rounds`,
    // filtered the same way.
    let overview = serde_json::to_vec(&serde_json::json!({
        "current_rounds": [listed(|r| r["status"] = 4.into()), listed(open)],
        "completed_round_count": 1679,
    }))
    .unwrap();
    let rounds: Value =
        serde_json::from_str(&open_rounds_json(SOURCE, STATIC, DYNAMIC, &overview, NOW).unwrap())
            .unwrap();
    assert_eq!(rounds.as_array().unwrap().len(), 1);
    assert_eq!(rounds[0]["roundId"], round_id().as_str());
    assert_eq!(
        open_rounds_json(
            SOURCE,
            STATIC,
            DYNAMIC,
            br#"{"completed_round_count":1679}"#,
            NOW
        )
        .unwrap(),
        "[]"
    );
}

#[test]
fn a_config_is_verified_once_for_the_same_bytes() {
    // Distinct bytes from every other test's (a trailing newline), so this one's first call verifies.
    let dynamic = [DYNAMIC, b"\n"].concat();
    let timed = |dynamic: &[u8]| {
        let started = std::time::Instant::now();
        trusted_round(SOURCE, STATIC, dynamic, &round_id(), ROUND).unwrap();
        started.elapsed()
    };
    let first = timed(&dynamic);
    let again = timed(&dynamic);
    assert!(
        again * 5 < first,
        "verified again: {first:?} then {again:?}"
    );
    // Other bytes are verified on their own: a tampered document is still refused.
    let mut tampered: Value = serde_json::from_slice(DYNAMIC).unwrap();
    let rounds = tampered["rounds"].as_object_mut().unwrap();
    let entry = rounds.get_mut(&round_id()).unwrap();
    entry["ea_pk"] = base64::engine::general_purpose::STANDARD
        .encode([7u8; 32])
        .into();
    let tampered = serde_json::to_vec(&tampered).unwrap();
    assert!(trusted_round(SOURCE, STATIC, &tampered, &round_id(), ROUND).is_err());
}
