// An identical keyed retry after a preset upgrade finds the retained
// operation instead of IDEMPOTENCY_CONFLICT; a changed intent still conflicts (#455).
// Fixture helpers mirror nu7-to-nu8-preset-rebind.rs (kept private there).
use serde_json::{Value, json};

const TEST_V2: &str = r#"{"encoding":"test","Overwinter":207500,"Sapling":280000,"Blossom":584000,"Heartwood":903800,"Canopy":1028500,"Nu5":1842420,"Nu6":2976000,"Nu6_1":3536500,"Nu6_2":4052000,"Nu6_3":4134000,"Nu7":4465026}"#;
const TEST_GENESIS: &str = "05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38";
const WORDS: &[u8] = b"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

fn genesis(display: &str) -> Vec<u8> {
    let mut bytes = hex::decode(display).unwrap();
    bytes.reverse();
    bytes
}

struct Funded {
    path: String,
    account: Value,
    token: u32,
}

fn funded_at(tip: u64, old: &str, format: &str, display: &str, network: &str) -> (Funded, u32) {
    use prost::Message;
    use zcash_client_backend::proto::compact_formats::CompactBlock;
    use zcash_client_backend::proto::service::TreeState;
    let shift: u64 = tip - 40_000;
    let genesis = genesis(display);
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/nu8-rebind-ops-{}.db", uuid::Uuid::new_v4());
    let g = crate::wallet::initialize_path(&path, format, old.as_bytes(), &genesis).unwrap();
    let mut fixture = super::pczt_build::scan_fixture_for(old.as_bytes(), true, false);
    let tree = TreeState::decode(
        &hex::decode(fixture["batches"][0]["priorTreeState"].as_str().unwrap()).unwrap()[..],
    )
    .unwrap();
    let tree = TreeState {
        network: network.into(),
        height: tree.height + shift,
        ..tree
    };
    fixture["batches"][0]["priorTreeState"] = json!(hex::encode(tree.encode_to_vec()));
    for block in fixture["batches"][0]["blocks"].as_array_mut().unwrap() {
        let mut b =
            CompactBlock::decode(&hex::decode(block.as_str().unwrap()).unwrap()[..]).unwrap();
        b.height += shift;
        *block = json!(hex::encode(b.encode_to_vec()));
    }
    fixture["target"]["height"] = json!(tip);
    let mut birthday = fixture["import"]["birthday"].clone();
    birthday["parameters"] = json!(hex::encode(old));
    birthday["genesis"] = json!(hex::encode(&genesis));
    birthday["firstScanHeight"] = json!(tip - 1);
    birthday["priorTreeState"] = fixture["batches"][0]["priorTreeState"].clone();
    let imported: Value = serde_json::from_str(
        &crate::wallet::signer::signer_create_account(
            g,
            "account_import_hd",
            &json!({"accountIndex":0,"birthday":birthday}).to_string(),
            WORDS.to_vec(),
            vec![],
        )
        .unwrap(),
    )
    .unwrap();
    let scan = |op: &str, input: Value| -> Value {
        serde_json::from_str(&crate::wallet::scan::scan_call(g, op, &input.to_string()).unwrap())
            .unwrap()
    };
    let mut revision = scan("scan_plan", json!({"target":fixture["target"]}))["revision"].clone();
    for batch in fixture["batches"].as_array().unwrap() {
        let mut input = batch.clone();
        input["target"] = fixture["target"].clone();
        input["revision"] = revision;
        revision = scan("scan_ingest_batch", input)["revision"].clone();
    }
    let wallet = Funded {
        path,
        account: imported["account"]["id"].clone(),
        token: imported["signerToken"].as_u64().unwrap() as u32,
    };
    (wallet, g)
}

fn keyed(w: &Funded, g: u32, key: &str, to: &Value, amount: &str) -> Result<Value, String> {
    let state: Value =
        serde_json::from_str(&crate::wallet::sync::sync_call(g, "scan_state", "{}").unwrap())
            .unwrap();
    let input = json!({
        "accountId": w.account,
        "revision": state["revision"],
        "idempotencyKey": key,
        "payments": [{"to": to, "amount": amount}],
        "policy": {
            "spendPools": ["sapling"], "transparent": "disallow", "changePool": "sapling",
            "feeRule": "zip317-standard",
            "confirmations": {"trusted": 1, "untrusted": 1, "allowZeroConfirmationShielding": false},
            "expiry": {"kind": "offset", "blocks": 40}, "lockExpiryBlocks": 20
        }
    });
    crate::wallet::proposal::proposal_call(g, "proposal_create", &input.to_string())
        .map(|s| serde_json::from_str(&s).unwrap())
}

fn finalized_bytes(g: u32, id: &str) -> Value {
    serde_json::from_str::<Value>(&crate::wallet::pczt_finalize::finalized_get(g, id).unwrap())
        .unwrap()["transactions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            json!([
                t["operationId"],
                t["txid"],
                t["bytes"],
                t["exactBytesSha256"]
            ])
        })
        .collect()
}

#[test]
fn keyed_retry_after_rebind_returns_the_original_operation() {
    let scheduled = TEST_V2.replace('}', ",\"Nu8\":4726000}");
    retry_after_rebind(
        TEST_V2,
        "zcash-js-network/2",
        TEST_GENESIS,
        "test",
        4_725_999,
        &scheduled,
    );
}

#[test]
fn mainnet_keyed_retry_from_either_preset_keeps_signed_bytes() {
    use super::nu7_to_nu8_preset_rebind::{MAIN_GENESIS, MAIN_V2};

    let scheduled = MAIN_V2.replace('}', ",\"Nu8\":3685000}");
    let unscheduled = MAIN_V2.replace('}', ",\"Nu8\":null}");
    for (old, format) in [
        (MAIN_V2, "zcash-js-network/2"),
        (unscheduled.as_str(), "zcash-js-network/3"),
    ] {
        retry_after_rebind(old, format, MAIN_GENESIS, "main", 3_684_999, &scheduled);
    }
}

// Sign an ordinary payment targeting activation under the old schedule and retry it after rebind.
fn retry_after_rebind(old: &str, format: &str, display: &str, network: &str, tip: u32, v3: &str) {
    let (w, g) = funded_at(u64::from(tip), old, format, display, network);
    let to = super::call(
        g,
        "address_next",
        json!({"accountId":w.account,"request":{"format":"transparent"}}),
    )
    .unwrap()["address"]
        .clone();
    let plan = keyed(&w, g, "retry-1", &to, "10000").unwrap();
    let id_owned = plan["operationId"].as_str().unwrap().to_string();
    let id = id_owned.as_str();
    let root = std::env::var("PCZT_PROVING_PARAMETERS").unwrap();
    let spend = std::fs::read(format!("{root}/sapling-spend.params")).unwrap();
    let output = std::fs::read(format!("{root}/sapling-output.params")).unwrap();
    let original: Value = serde_json::from_str(
        &crate::wallet::pczt_build::pczt_build_call(
            g,
            "pczt_build",
            &json!({"operationId":plan["operationId"],"proposalId":plan["proposalId"],
                "reviewCommitment":plan["reviewCommitment"]})
            .to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    let signed = crate::wallet::signer::signer_authorize(
        w.token,
        old.as_bytes(),
        &genesis(display),
        plan["targetHeight"].as_u64().unwrap() as u32,
        plan["branchId"].as_u64().unwrap() as u32,
        &hex::decode(original["bytes"].as_str().unwrap()).unwrap(),
        4194304,
    )
    .unwrap();
    let retained: Value = serde_json::from_str(
        &crate::wallet::pczt_build::pczt_import_call(g, id, &signed, 4194304).unwrap(),
    )
    .unwrap();
    let proven: Value = serde_json::from_str(
        &crate::wallet::pczt_prove::pczt_prove_call(
            g,
            id,
            retained["artifactId"].as_str().unwrap(),
            &spend,
            &output,
            4194304,
        )
        .unwrap(),
    )
    .unwrap();
    let finalized: Value = serde_json::from_str(
        &crate::wallet::pczt_finalize::pczt_finalize_call(
            g,
            id,
            proven["artifactId"].as_str().unwrap(),
            &spend,
            &output,
            4194304,
        )
        .unwrap(),
    )
    .unwrap();
    let call = |command: &str, input: Value| -> Value {
        serde_json::from_str(
            &crate::wallet::payment::payment_call(g, command, &input.to_string()).unwrap(),
        )
        .unwrap()
    };
    let tip_hash = {
        let conn = rusqlite::Connection::open(&w.path).unwrap();
        let mut h: Vec<u8> = conn
            .query_row("SELECT hash FROM blocks WHERE height=?1", [tip], |r| {
                r.get(0)
            })
            .unwrap();
        h.reverse();
        hex::encode(h)
    };
    let observed = call(
        "payment_observe",
        json!({"operationId":id,"stepIndex":0,"wallTimeMs":1000,
        "observation":{"sourceId":"fixture","observedAt":"2026-09-13T00:00:00.000Z","txid":finalized["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":tip,"hash":tip_hash},"priorInclusion":null}}),
    );
    call(
        "payment_attempt_begin",
        json!({"operationId":id,"stepIndex":0,"sourceId":"fixture",
        "routeBinding":"01".repeat(32),"mode":"explicit","origin":"broadcast","wallTimeMs":1000,
        "monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],"maximum":2097152}),
    );
    let signed = finalized_bytes(g, id);
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
    let genesis = genesis(display);
    let g = crate::wallet::initialize_path(&w.path, "zcash-js-network/3", v3.as_bytes(), &genesis)
        .unwrap();
    assert_eq!(crate::wallet::storage_binding(g).unwrap(), v3.as_bytes());
    // The identical keyed retry names the retained operation, txid and signed bytes.
    let retry = keyed(&w, g, "retry-1", &to, "10000").unwrap();
    assert_eq!(retry["operationId"], plan["operationId"], "{retry}");
    let after = finalized_bytes(g, id);
    // The facade's pre-execution lookup (propose-intent.ts) takes the same path.
    let state: Value =
        serde_json::from_str(&crate::wallet::sync::sync_call(g, "scan_state", "{}").unwrap())
            .unwrap();
    let mut lookup = json!({
        "accountId": w.account, "revision": state["revision"], "idempotencyKey": "retry-1",
        "payments": [{"to": to, "amount": "10000"}],
        "policy": {
            "spendPools": ["sapling"], "transparent": "disallow", "changePool": "sapling",
            "feeRule": "zip317-standard",
            "confirmations": {"trusted": 1, "untrusted": 1, "allowZeroConfirmationShielding": false},
            "expiry": {"kind": "offset", "blocks": 40}, "lockExpiryBlocks": 20
        }
    });
    let found: Value = serde_json::from_str(
        &crate::wallet::proposal::proposal_call(g, "proposal_lookup_intent", &lookup.to_string())
            .unwrap(),
    )
    .unwrap();
    assert_eq!(found["operationId"], plan["operationId"], "{found}");
    lookup["payments"][0]["amount"] = json!("10001");
    assert_eq!(
        crate::wallet::proposal::proposal_call(g, "proposal_lookup_intent", &lookup.to_string())
            .unwrap_err(),
        "IDEMPOTENCY_CONFLICT"
    );
    assert_eq!(after, signed);
    assert_eq!(after[0][1], finalized["txid"]);
    // A changed amount or recipient under the same key still conflicts.
    assert_eq!(
        keyed(&w, g, "retry-1", &to, "10001").unwrap_err(),
        "IDEMPOTENCY_CONFLICT"
    );
    let other = super::call(
        g,
        "address_next",
        json!({"accountId":w.account,"request":{"format":"transparent"}}),
    )
    .unwrap()["address"]
        .clone();
    assert_ne!(other, to);
    assert_eq!(
        keyed(&w, g, "retry-1", &other, "10000").unwrap_err(),
        "IDEMPOTENCY_CONFLICT"
    );
    // No replacement operation was created.
    let conn = rusqlite::Connection::open(&w.path).unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM ext_wallet_proposals", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(count, 1);
    // NU7 bytes are never submitted at a height /3 makes NU8.
    let call = |command: &str, input: Value| {
        crate::wallet::payment::payment_call(g, command, &input.to_string())
            .map(|s| serde_json::from_str::<Value>(&s).unwrap())
    };
    let observed = call("payment_observe", json!({"operationId":id,"stepIndex":0,"wallTimeMs":9_000_001,
        "observation":{"sourceId":"fixture","observedAt":"2026-09-14T00:00:00.000Z","txid":finalized["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":tip,"hash":tip_hash},"priorInclusion":null}}))
    .unwrap();
    assert_eq!(
        call("payment_attempt_begin", json!({"operationId":id,"stepIndex":0,"sourceId":"fixture",
            "routeBinding":"01".repeat(32),"mode":"explicit","origin":"broadcast","wallTimeMs":9_000_002,
            "monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],"maximum":2097152}))
        .unwrap_err(),
        "PAYMENT_BLOCKED"
    );
    let state = call("payment_get", json!({"operationId":id})).unwrap();
    assert_eq!(state["state"]["phase"], "observing", "{state}");
    crate::wallet::storage_close(g).unwrap();
}
