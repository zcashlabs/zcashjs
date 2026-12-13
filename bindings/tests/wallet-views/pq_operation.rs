//! PQ v7 operations on the common journal (#459 Stage 2+3), end to end in Rust: an
//! Ironwood-funded wallet with no PQ account state pays a Bonsai receiver.
use super::*;
use zcash_keys::keys::UnifiedFullViewingKey;

const WORDS: &str =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

fn nu8_params() -> Vec<u8> {
    std::str::from_utf8(PARAMS)
        .unwrap()
        .replace('}', ",\"Nu7\":110,\"Nu8\":120}")
        .into_bytes()
}

fn pq(g: u32, op: &str, input: Value) -> std::result::Result<Value, String> {
    crate::wallet::pq_operation_call(g, op, &input.to_string())
        .map(|s| serde_json::from_str(&s).unwrap())
}
fn pay(g: u32, op: &str, input: Value) -> std::result::Result<Value, String> {
    crate::wallet::payment_call(g, op, &input.to_string())
        .map(|s| serde_json::from_str(&s).unwrap())
}
fn revision(g: u32) -> Value {
    let state: Value =
        serde_json::from_str(&crate::wallet::sync::sync_call(g, "scan_state", "{}").unwrap())
            .unwrap();
    state["revision"].clone()
}

/// Opens an NU8 regtest wallet at `path`, importing (on first open) the signer account and
/// scanning one block holding a 5 ZEC... (5,000,000 zat) Ironwood note to it, plus a
/// confirming block. Returns the generation, account id and signer token.
fn funded(path: &str) -> (u32, String, u32) {
    let params = nu8_params();
    let g = crate::wallet::initialize_path(path, "zcash-js-network/3", &params, &[3; 32]).unwrap();
    let p = crate::Document::parse(&params).unwrap();
    let seed = bip39::Mnemonic::parse(WORDS).unwrap().to_seed("");
    let key: UnifiedFullViewingKey =
        UnifiedSpendingKey::from_seed(&p, &seed, zip32::AccountId::ZERO)
            .unwrap()
            .to_unified_full_viewing_key();
    let state = TreeState {
        network: "regtest".into(),
        height: 39998,
        hash: "07".repeat(32),
        time: 1,
        sapling_tree: "000000".into(),
        orchard_tree: "000000".into(),
        ironwood_tree: "000000".into(),
    };
    let birthday = json!({"parameters":hex::encode(&params),"genesis":"03".repeat(32),"firstScanHeight":39999,
        "priorTreeState":hex::encode(state.encode_to_vec()),"source":"checkpoint"});
    let created: Value = serde_json::from_str(
        &crate::wallet::signer::signer_create_account(
            g,
            "account_import_hd",
            &json!({"accountIndex":0,"birthday":birthday}).to_string(),
            WORDS.as_bytes().to_vec(),
            vec![],
        )
        .unwrap(),
    )
    .unwrap();
    let mut block = balance_block(&key, 50_000, 5_000_000);
    block.height = 39999;
    block.hash = vec![9; 32];
    let confirmation = zcash_client_backend::proto::compact_formats::CompactBlock {
        height: 40000,
        hash: vec![8; 32],
        prev_hash: block.hash.clone(),
        time: 2,
        chain_metadata: block.chain_metadata,
        ..Default::default()
    };
    let scan = |operation: &str, input: Value| -> Value {
        serde_json::from_str(
            &crate::wallet::scan::scan_call(g, operation, &input.to_string()).unwrap(),
        )
        .unwrap()
    };
    let target = json!({"height":40000,"hash":"08".repeat(32)});
    let plan = scan("scan_plan", json!({"target":target}));
    scan(
        "scan_ingest_batch",
        json!({"priorTreeState":hex::encode(state.encode_to_vec()),"blocks":[hex::encode(block.encode_to_vec()),hex::encode(confirmation.encode_to_vec())],
            "target":target,"revision":plan["revision"]}),
    );
    (
        g,
        created["account"]["id"].as_str().unwrap().to_owned(),
        created["signerToken"].as_u64().unwrap() as u32,
    )
}

fn bonsai_address() -> String {
    let (_, receiver) =
        crate::wallet::pq_send::tests::bonsai_coin(&secrecy::SecretVec::new(vec![3u8; 32]), 0, 1);
    receiver.address()
}

fn propose(
    g: u32,
    account: &str,
    amount: &str,
    extra: Value,
) -> std::result::Result<Value, String> {
    let mut input = json!({"revision":revision(g),"accountId":account,"to":bonsai_address(),"amount":amount,
        "funding":"ironwood",
        "confirmations": {"trusted": 1, "untrusted": 1, "allowZeroConfirmationShielding": false},"allowBonsaiRecipient":true});
    for (k, v) in extra.as_object().unwrap() {
        input[k] = v.clone();
    }
    pq(g, "pq_propose", input)
}

fn count(path: &str, sql: &str) -> i64 {
    rusqlite::Connection::open(path)
        .unwrap()
        .query_row(sql, [], |r| r.get(0))
        .unwrap()
}

#[test]
fn pq_operation_ironwood_to_bonsai_lifecycle() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-{}.db", uuid::Uuid::new_v4());
    let (g, account, token) = funded(&path);
    // The sender never provisioned a Bonsai key: no PQ account state at all.
    assert_eq!(
        count(&path, "SELECT count(*) FROM pq_transparent_accounts"),
        0
    );

    // Transparent delivery needs explicit permission.
    let mut refused = json!({"allowBonsaiRecipient":false});
    assert_eq!(
        propose(g, &account, "100000", refused.take()).unwrap_err(),
        "RECIPIENT_CONSENT_REQUIRED"
    );
    // The full original address is validated before any receiver is extracted: an
    // expiring Ironwood UA is refused as such, not as an ordinary route.
    let p = crate::Document::parse(&nu8_params()).unwrap();
    let seed = bip39::Mnemonic::parse(WORDS).unwrap().to_seed("");
    let orchard = UnifiedSpendingKey::from_seed(&p, &seed, zip32::AccountId::ZERO)
        .unwrap()
        .to_unified_full_viewing_key()
        .orchard()
        .unwrap()
        .address_at(0u32, zip32::Scope::External);
    let ua = |expiry: Option<u32>| {
        zcash_keys::address::UnifiedAddress::from_receivers(
            Some(orchard),
            None,
            None,
            expiry.map(Into::into),
            None,
        )
        .unwrap()
        .encode(&p)
    };
    assert_eq!(
        propose(g, &account, "100000", json!({"to":ua(Some(50000))})).unwrap_err(),
        "INVALID_ADDRESS"
    );
    assert_eq!(
        propose(g, &account, "100000", json!({"to":ua(None)})).unwrap_err(),
        "UNSUPPORTED_ROUTE"
    );
    assert_eq!(
        propose(g, &account, "100000", json!({"revision":"stale"})).unwrap_err(),
        "STALE_REVISION"
    );

    // 1. Propose and cancel: one transaction each, nothing left reserved.
    let first = propose(g, &account, "100000", json!({})).unwrap();
    assert_eq!(first["route"], "ironwood-bonsai");
    assert_eq!(first["txVersion"], 7);
    assert!(first.get("pczt").is_none());
    let text = first.to_string();
    assert!(!text.contains("pczt\"") && !text.contains("viewingKey"));
    assert_eq!(
        count(&path, "SELECT count(*) FROM pq_transparent_proposals"),
        1
    );
    let op1 = first["operationId"].clone();
    // An Ironwood-funded request carries the full viewing key: never exported.
    assert_eq!(
        pq(g, "pq_export", json!({"operationId":op1})).unwrap_err(),
        "EXTERNAL_SIGNING_UNSUPPORTED"
    );
    assert_eq!(
        count(&path, "SELECT max(exposure) FROM ext_wallet_pq_operations"),
        0
    );
    // Ordinary proposal reads do not see it; payment reads do, in the shared shape.
    assert_eq!(
        crate::wallet::proposal::proposal_call(
            g,
            "proposal_get",
            &json!({"operationId":op1}).to_string()
        )
        .unwrap(),
        "null"
    );
    let state = pay(g, "payment_get", json!({"operationId":op1})).unwrap();
    assert_eq!(state["state"]["phase"], "proposed");
    assert_eq!(
        state["state"]["missing"],
        json!(["authorization", "finalizedBytes"])
    );
    assert_eq!(state["state"]["pq"]["engine"]["holdActive"], true);
    let list = pay(g, "payment_list", json!({"afterSequence":"0","limit":10})).unwrap();
    assert_eq!(list["items"][0]["operationId"], op1);
    assert_eq!(
        pay(g, "payment_abandon", json!({"operationId":op1})).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    let cancelled = pq(g, "pq_cancel", json!({"operationId":op1})).unwrap();
    assert_eq!(cancelled["state"]["phase"], "abandoned");
    assert_eq!(
        count(&path, "SELECT count(*) FROM pq_transparent_proposals"),
        0
    );

    // 2. Backfill: an engine payment the journal does not know (its association removed
    // as if the payment predated the journal) is associated on the next open.
    let second = propose(g, &account, "100000", json!({})).unwrap();
    let op2 = second["operationId"].as_str().unwrap().to_owned();
    crate::wallet::storage_close(g).unwrap();
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch(&format!(
            "PRAGMA foreign_keys=OFF; DELETE FROM ext_wallet_pq_operations WHERE operation=X'{op2}'; DELETE FROM ext_wallet_proposals WHERE operation=X'{op2}';"
        ))
        .unwrap();
    }
    let g = crate::wallet::initialize_path(&path, "zcash-js-network/3", &nu8_params(), &[3; 32])
        .unwrap();
    assert_eq!(
        count(
            &path,
            "SELECT count(*) FROM ext_wallet_pq_operations WHERE exposure=2"
        ),
        1
    );
    // Reopening again creates nothing more.
    crate::wallet::storage_close(g).unwrap();
    let g = crate::wallet::initialize_path(&path, "zcash-js-network/3", &nu8_params(), &[3; 32])
        .unwrap();
    assert_eq!(
        count(&path, "SELECT count(*) FROM ext_wallet_pq_operations"),
        2
    );
    let backfilled: String = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT lower(hex(operation)) FROM ext_wallet_pq_operations WHERE exposure=2",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let state = pay(g, "payment_get", json!({"operationId":backfilled})).unwrap();
    assert_eq!(state["state"]["pq"]["exposure"], "unknown");
    assert_eq!(state["state"]["pq"]["route"], "ironwood-bonsai");
    // Unknown exposure: release only on explicit confirmation.
    assert_eq!(
        pq(g, "pq_cancel", json!({"operationId":backfilled})).unwrap_err(),
        "CONFIRMATION_REQUIRED"
    );
    pq(
        g,
        "pq_cancel",
        json!({"operationId":backfilled,"confirmNoExternalSignature":true}),
    )
    .unwrap();

    // 3. Idempotent proposal, local sign, broadcast admission.
    let keyed = json!({"idempotencyKey":"invoice-1"});
    let third = propose(g, &account, "200000", keyed.clone()).unwrap();
    let op3 = third["operationId"].clone();
    assert_eq!(
        propose(g, &account, "200000", keyed.clone()).unwrap(),
        third
    );
    assert_eq!(
        propose(g, &account, "300000", keyed.clone()).unwrap_err(),
        "IDEMPOTENCY_CONFLICT"
    );
    // A pending PQ operation blocks account removal.
    assert_eq!(
        crate::wallet::account_lifecycle_call(
            g,
            "account_remove",
            &json!({"accountId":account,"acknowledge":"deletes-local-history"}).to_string()
        )
        .unwrap_err(),
        "OPERATION_PENDING"
    );
    let signed: Value = serde_json::from_str(
        &crate::wallet::pq_operation_sign(g, &json!({"operationId":op3}).to_string(), token)
            .unwrap(),
    )
    .unwrap();
    // A repeated sign returns the committed result without proving again.
    let again: Value = serde_json::from_str(
        &crate::wallet::pq_operation_sign(g, &json!({"operationId":op3}).to_string(), token)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(again["txid"], signed["txid"]);
    assert_eq!(again["exactBytesSha256"], signed["exactBytesSha256"]);
    assert_eq!(
        pq(g, "pq_cancel", json!({"operationId":op3})).unwrap_err(),
        "ALREADY_SIGNED"
    );
    let state = pay(g, "payment_get", json!({"operationId":op3})).unwrap();
    assert_eq!(state["state"]["phase"], "ready");
    assert_eq!(state["state"]["steps"][0]["txid"], signed["txid"]);
    // Attempts start only through engine admission.
    let observed = pay(g, "payment_observe", json!({"operationId":op3,"stepIndex":0,"wallTimeMs":1000,
        "observation":{"sourceId":"fixture","observedAt":"2026-12-13T00:00:00.000Z","txid":signed["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":40000,"hash":"08".repeat(32)},"priorInclusion":null}})).unwrap();
    let begin = json!({"operationId":op3,"stepIndex":0,"sourceId":"fixture","routeBinding":null,"mode":"explicit",
        "origin":"broadcast","wallTimeMs":1000,"monotonicElapsedMs":0,"observationSequence":observed["observationSequence"],"maximum":2097152});
    assert_eq!(
        pay(g, "payment_attempt_begin", begin.clone()).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    let mut replies = serde_json::Map::new();
    let ready = loop {
        let mut input = begin.clone();
        input["replies"] = Value::Object(replies.clone());
        let out = pq(g, "pq_broadcast", input).unwrap();
        if out["status"] == "ready" {
            break out;
        }
        assert_eq!(out["status"], "needs", "{out}");
        assert_eq!(count(&path, "SELECT count(*) FROM ext_wallet_attempts"), 0);
        for r in out["requests"].as_array().unwrap() {
            let answer = match r["method"].as_str().unwrap() {
                "getLightdInfo" => json!({"pqTransparentSupport":true,"chainName":"regtest"}),
                "getLatestBlock" => json!({"height":40000,"hash":"08".repeat(32)}),
                m => panic!("unexpected {m}"),
            };
            replies.insert(r["id"].as_str().unwrap().to_owned(), answer);
        }
    };
    assert_eq!(ready["txid"], signed["txid"]);
    use sha2::Digest;
    let bytes = hex::decode(ready["bytes"].as_str().unwrap()).unwrap();
    assert_eq!(
        json!(hex::encode(sha2::Sha256::digest(&bytes))),
        signed["exactBytesSha256"]
    );
    assert_eq!(
        count(
            &path,
            "SELECT count(*) FROM ext_wallet_attempts WHERE outcome='started'"
        ),
        1
    );
    let state = pay(g, "payment_get", json!({"operationId":op3})).unwrap();
    assert_eq!(state["state"]["phase"], "observing");
    // An outstanding attempt blocks another dispatch.
    let mut input = begin.clone();
    input["replies"] = Value::Object(replies.clone());
    assert!(pq(g, "pq_broadcast", input).is_err());
    let finished = pay(
        g,
        "payment_attempt_finish",
        json!({"operationId":op3,"attemptId":ready["attemptId"],
        "outcome":"acknowledged","txid":signed["txid"],"wallTimeMs":2000}),
    )
    .unwrap();
    assert_eq!(
        finished["state"]["steps"][0]["attempts"][0]["outcome"],
        "acknowledged"
    );
    // The signed payment's hold still blocks account removal.
    assert_eq!(
        crate::wallet::account_lifecycle_call(
            g,
            "account_remove",
            &json!({"accountId":account,"acknowledge":"deletes-local-history"}).to_string()
        )
        .unwrap_err(),
        "OPERATION_PENDING"
    );
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}
