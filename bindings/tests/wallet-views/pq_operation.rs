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
/// scanning one block from `balance_block` (a 50,000 zat Sapling output and a 5,000,000 zat
/// (0.05 ZEC) Orchard-protocol output, spendable here as the Ironwood note) to it, plus a
/// confirming block. Returns the generation, account id and signer token.
fn funded(path: &str) -> (u32, String, u32) {
    let (g, account, token, _) = funded_chain(path);
    (g, account, token)
}

/// [`funded`], also returning the tree state after the scanned blocks (at 40000).
fn funded_chain(path: &str) -> (u32, String, u32, TreeState) {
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
    let after = {
        use zcash_primitives::merkle_tree::{HashSer, write_commitment_tree};
        let (mut sapling, mut orchard, mut ironwood) = (
            state.sapling_tree().unwrap(),
            state.orchard_tree().unwrap(),
            state.ironwood_tree().unwrap(),
        );
        for b in [&block, &confirmation] {
            for tx in &b.vtx {
                for o in &tx.outputs {
                    sapling.append(HashSer::read(&o.cmu[..]).unwrap()).unwrap();
                }
                for a in &tx.actions {
                    orchard.append(HashSer::read(&a.cmx[..]).unwrap()).unwrap();
                }
                for a in &tx.ironwood_actions {
                    ironwood.append(HashSer::read(&a.cmx[..]).unwrap()).unwrap();
                }
            }
        }
        let encode = |write: &dyn Fn(&mut Vec<u8>)| {
            let mut buf = vec![];
            write(&mut buf);
            hex::encode(buf)
        };
        TreeState {
            network: "regtest".into(),
            height: 40000,
            hash: "08".repeat(32),
            time: 2,
            sapling_tree: encode(&|b| write_commitment_tree(&sapling, b).unwrap()),
            orchard_tree: encode(&|b| write_commitment_tree(&orchard, b).unwrap()),
            ironwood_tree: encode(&|b| write_commitment_tree(&ironwood, b).unwrap()),
        }
    };
    (
        g,
        created["account"]["id"].as_str().unwrap().to_owned(),
        created["signerToken"].as_u64().unwrap() as u32,
        after,
    )
}

/// Scans one empty block at 40001 (hash `index_hash(40001)`) on top of the chain
/// [`funded_chain`] scanned, whose tree state at 40000 is `prior`: the ordinary scan catches
/// up with an index one block ahead.
fn scan_one_more(g: u32, prior: &TreeState) {
    let block = zcash_client_backend::proto::compact_formats::CompactBlock {
        height: 40001,
        hash: hex::decode(index_hash(40001)).unwrap(),
        prev_hash: vec![8; 32],
        time: 3,
        chain_metadata: Some(
            zcash_client_backend::proto::compact_formats::ChainMetadata {
                sapling_commitment_tree_size: prior.sapling_tree().unwrap().size() as u32,
                orchard_commitment_tree_size: prior.orchard_tree().unwrap().size() as u32,
                ironwood_commitment_tree_size: prior.ironwood_tree().unwrap().size() as u32,
                ..Default::default()
            },
        ),
        ..Default::default()
    };
    let scan = |operation: &str, input: Value| -> Value {
        serde_json::from_str(
            &crate::wallet::scan::scan_call(g, operation, &input.to_string()).unwrap(),
        )
        .unwrap()
    };
    let target = json!({"height":40001,"hash":index_hash(40001)});
    let plan = scan("scan_plan", json!({"target":target}));
    scan(
        "scan_ingest_batch",
        json!({"priorTreeState":hex::encode(prior.encode_to_vec()),"blocks":[hex::encode(block.encode_to_vec())],
            "target":target,"revision":plan["revision"]}),
    );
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
        json!(["authority", "finalizedBytes"])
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
    // A signed payment's inputs stay held through the engine's settlement window.
    let expiry = state["state"]["steps"][0]["expiry"]["height"]
        .as_u64()
        .unwrap();
    assert_eq!(state["state"]["lockExpiryHeight"], json!(expiry + 1000));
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
    // The tip moving between the engine's two index reads (before and
    // after it validates the payment) must refuse admission and record no attempt.
    let mut moving = serde_json::Map::new();
    let refused = loop {
        let mut input = begin.clone();
        input["replies"] = Value::Object(moving.clone());
        match pq(g, "pq_broadcast", input) {
            Ok(out) if out["status"] == "needs" => {
                for r in out["requests"].as_array().unwrap() {
                    let id = r["id"].as_str().unwrap();
                    let answer = match r["method"].as_str().unwrap() {
                        "getLightdInfo" => {
                            json!({"pqTransparentSupport":true,"chainName":"regtest"})
                        }
                        "getLatestBlock" if id == "latest" => {
                            json!({"height":40000,"hash":"08".repeat(32)})
                        }
                        "getLatestBlock" => json!({"height":40001,"hash":"09".repeat(32)}),
                        m => panic!("unexpected {m}"),
                    };
                    moving.insert(id.to_owned(), answer);
                }
                assert!(moving.len() < 16, "bounded replay");
            }
            other => break other,
        }
    };
    assert!(refused.is_err(), "a moved tip must refuse admission");
    assert_eq!(count(&path, "SELECT count(*) FROM ext_wallet_attempts"), 0);
    // The size bound applies to the engine's exact bytes, before any attempt is recorded.
    let mut small = serde_json::Map::new();
    let oversized = loop {
        let mut input = begin.clone();
        input["maximum"] = json!(100);
        input["replies"] = Value::Object(small.clone());
        match pq(g, "pq_broadcast", input) {
            Ok(out) if out["status"] == "needs" => {
                for r in out["requests"].as_array().unwrap() {
                    let answer = match r["method"].as_str().unwrap() {
                        "getLightdInfo" => {
                            json!({"pqTransparentSupport":true,"chainName":"regtest"})
                        }
                        "getLatestBlock" => json!({"height":40000,"hash":"08".repeat(32)}),
                        m => panic!("unexpected {m}"),
                    };
                    small.insert(r["id"].as_str().unwrap().to_owned(), answer);
                }
                assert!(small.len() < 16, "bounded replay");
            }
            other => break other,
        }
    };
    assert_eq!(oversized.unwrap_err(), "RESOURCE_LIMIT");
    assert_eq!(count(&path, "SELECT count(*) FROM ext_wallet_attempts"), 0);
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
    // A fresh observation while the attempt is outstanding: another dispatch is blocked
    // (not a stale-observation refusal).
    let fresh = pay(g, "payment_observe", json!({"operationId":op3,"stepIndex":0,"wallTimeMs":1500,
        "observation":{"sourceId":"fixture","observedAt":"2026-12-13T00:00:01.000Z","txid":signed["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":40000,"hash":"08".repeat(32)},"priorInclusion":null}})).unwrap();
    let mut input = begin.clone();
    input["observationSequence"] = fresh["observationSequence"].clone();
    input["replies"] = Value::Object(replies.clone());
    assert_eq!(pq(g, "pq_broadcast", input).unwrap_err(), "PAYMENT_BLOCKED");
    // Reopen with the attempt still started: reconciliation makes it unknown, and an
    // explicit retry releases the identical bytes.
    crate::wallet::storage_close(g).unwrap();
    let g = crate::wallet::initialize_path(&path, "zcash-js-network/3", &nu8_params(), &[3; 32])
        .unwrap();
    let reconciled = pay(
        g,
        "payment_reconcile",
        json!({"operationId":op3,"wallTimeMs":1600}),
    )
    .unwrap();
    assert_eq!(
        reconciled["state"]["steps"][0]["attempts"][0]["outcome"],
        "unknown"
    );
    let retry = admit(g, op3.as_str().unwrap(), &path, &[], 1700);
    assert_eq!(retry["bytes"], ready["bytes"]);
    assert_ne!(retry["attemptId"], ready["attemptId"]);
    let finished = pay(
        g,
        "payment_attempt_finish",
        json!({"operationId":op3,"attemptId":retry["attemptId"],
        "outcome":"acknowledged","txid":signed["txid"],"wallTimeMs":2000}),
    )
    .unwrap();
    assert_eq!(
        finished["state"]["steps"][0]["attempts"][1]["outcome"],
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

/// A Bonsai-funded wallet: the account's first Bonsai key receives two coins, found by the
/// wallet's own PQ discovery from synthetic index answers (no network).
fn bonsai_funded(path: &str) -> (u32, String) {
    let (g, account, _) = bonsai_funded_chain(path);
    (g, account)
}

/// [`bonsai_funded`], also returning the tree state at 40000 (see [`funded_chain`]).
fn bonsai_funded_chain(path: &str) -> (u32, String, TreeState) {
    use crate::wallet::pq_send::{self, tests::bonsai_coin};
    use zcash_client_backend::pq_transparent::payment::PaymentAmount;
    let (g, account, _, after) = funded_chain(path);
    // A restored account provisions its keys, then needs initial discovery before issuing.
    assert_eq!(
        crate::wallet::pq_address_call(
            g,
            &json!({"accountId":account}).to_string(),
            WORDS.as_bytes().to_vec(),
            vec![],
        )
        .unwrap_err(),
        "SYNC_REQUIRED"
    );
    // The account's first Bonsai key, derived as its signer derives it.
    let seed = crate::wallet::pq_address::seed_from_mnemonic(
        secrecy::SecretVec::new(WORDS.into()),
        secrecy::SecretVec::new(vec![]),
    )
    .unwrap();
    let ours = bonsai_coin(&seed, 0, 1).1.address();
    let p = crate::Document::parse(&nu8_params()).unwrap();
    let at = 40001u32.into();
    let other = secrecy::SecretVec::new(vec![3u8; 32]);
    let to_us = pq_send::destination(&p, at, &ours).unwrap().unwrap();
    let funding: Vec<String> = [1u32, 2]
        .iter()
        .map(|i| {
            let (theirs, _) = bonsai_coin(&other, *i, 9_000_000);
            let q = pq_send::quote(&p, at, &[theirs], &to_us, PaymentAmount::Max, None).unwrap();
            let mut f = pq_send::import(&q.pczt.serialize(), &p, at).unwrap();
            assert_eq!(pq_send::sign_with_seed(&mut f, &other, &p, at).unwrap(), 1);
            hex::encode(
                pq_send::verify_and_extract(&q.pczt.serialize(), &f.serialize(), &p, at)
                    .unwrap()
                    .1,
            )
        })
        .collect();
    let funding: Vec<(String, u64)> = funding.into_iter().map(|d| (d, 39999)).collect();
    discover(g, &account, &ours, &funding);
    (g, account, after)
}

fn index_hash(h: u64) -> String {
    match h {
        40000 => "08".repeat(32),
        39999 => "09".repeat(32),
        39998 => "07".repeat(32),
        h => hex::encode([h as u8; 32]),
    }
}

/// Runs the account's Bonsai discovery to completion over synthetic index answers at tip
/// 40000, in which `ours` received `txs` (raw transaction hex, mined height).
fn discover(g: u32, account: &str, ours: &str, txs: &[(String, u64)]) {
    discover_with(g, account, ours, txs, false).unwrap()
}

/// [`discover`], returning the native failure. With `moved`, every block read made after a
/// receiver-history read answers a different hash at the same height: the index changed
/// branches while the history was read.
fn discover_with(
    g: u32,
    account: &str,
    ours: &str,
    txs: &[(String, u64)],
    moved: bool,
) -> std::result::Result<(), String> {
    discover_tip(g, account, ours, txs, moved, 40000)
}

/// [`discover_with`] over an index whose tip is `tip`.
fn discover_tip(
    g: u32,
    account: &str,
    ours: &str,
    txs: &[(String, u64)],
    moved: bool,
    tip: u64,
) -> std::result::Result<(), String> {
    let block = |h: u64| json!({"height":h,"hash":index_hash(h),"prevHash":index_hash(h-1)});
    let mut replies = serde_json::Map::new();
    for _ in 0..64 {
        let out: Value = serde_json::from_str(
            &crate::wallet::pq_history_call(
                g,
                "sync",
                &json!({"accountId":account,"replies":replies,
                    "confirmations":{"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false}})
                .to_string(),
            )?,
        )
        .unwrap();
        match out["status"].as_str().unwrap() {
            "complete" => return Ok(()),
            "needs" => {
                for r in out["requests"].as_array().unwrap() {
                    let range =
                        |r: &Value| (r["start"].as_u64().unwrap(), r["end"].as_u64().unwrap());
                    let answer = match r["method"].as_str().unwrap() {
                        "getLightdInfo" => {
                            json!({"pqTransparentSupport":true,"chainName":"regtest"})
                        }
                        "getLatestBlock" => json!({"height":tip,"hash":index_hash(tip)}),
                        "getBlock" if moved && r["id"].as_str().unwrap().contains(":after:") => {
                            let h = r["height"].as_u64().unwrap();
                            json!({"height":h,"hash":"aa".repeat(32),"prevHash":index_hash(h-1)})
                        }
                        "getBlock" => block(r["height"].as_u64().unwrap()),
                        "getBlockRange" => {
                            let (s, e) = range(r);
                            Value::Array((s.min(e)..=s.max(e)).map(block).collect())
                        }
                        "getTaddressTransactions" => {
                            let (s, e) = range(r);
                            Value::Array(
                                txs.iter()
                                    .filter(|(_, h)| {
                                        r["address"] == json!(ours) && (s..=e).contains(h)
                                    })
                                    .map(|(d, h)| json!({"data":d,"height":h}))
                                    .collect(),
                            )
                        }
                        m => panic!("unexpected request {m}"),
                    };
                    replies.insert(r["id"].as_str().unwrap().to_owned(), answer);
                }
            }
            s => panic!("{s}: {out}"),
        }
    }
    panic!("discovery did not complete")
}

#[test]
fn pq_operation_bonsai_funded_export_import_sign_and_backfill() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-bonsai-{}.db", uuid::Uuid::new_v4());
    let (g, account) = bonsai_funded(&path);
    let confirmations = json!({"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false});
    let propose = |g: u32, amount: &str| {
        pq(
            g,
            "pq_propose",
            json!({"revision":revision(g),"accountId":account,"to":bonsai_address(),
            "amount":amount,"funding":"bonsai","allowBonsaiRecipient":true,"confirmations":confirmations}),
        )
    };
    let seed = crate::wallet::pq_address::seed_from_mnemonic(
        secrecy::SecretVec::new(WORDS.into()),
        secrecy::SecretVec::new(vec![]),
    )
    .unwrap();
    let p = crate::Document::parse(&nu8_params()).unwrap();

    // External signer: the exposure is committed before the request is returned.
    let a = propose(g, "1000000").unwrap();
    assert_eq!(a["route"], "bonsai-bonsai");
    let op_a = a["operationId"].clone();
    let exported = pq(g, "pq_export", json!({"operationId":op_a})).unwrap();
    assert_eq!(exported["funding"].as_array().unwrap().len(), 1);
    let state = pay(g, "payment_get", json!({"operationId":op_a})).unwrap();
    assert_eq!(state["state"]["phase"], "awaitingAuthorization");
    assert_eq!(state["state"]["pq"]["exposure"], "external");
    let mut external = crate::wallet::pq_send::import(
        &hex::decode(exported["pczt"].as_str().unwrap()).unwrap(),
        &p,
        40001u32.into(),
    )
    .unwrap();
    assert_eq!(
        crate::wallet::pq_send::sign_with_seed(&mut external, &seed, &p, 40001u32.into()).unwrap(),
        1
    );
    let reply = hex::encode(external.serialize());
    // The unsigned request is no authorization.
    assert_eq!(
        pq(
            g,
            "pq_import",
            json!({"operationId":op_a,"pczt":exported["pczt"]})
        )
        .unwrap_err(),
        "SIGNATURE_INVALID"
    );
    let imported = pq(g, "pq_import", json!({"operationId":op_a,"pczt":reply})).unwrap();
    // A replayed reply returns the committed result.
    assert_eq!(
        pq(g, "pq_import", json!({"operationId":op_a,"pczt":reply})).unwrap(),
        imported
    );
    assert_eq!(
        pq(
            g,
            "pq_cancel",
            json!({"operationId":op_a,"confirmNoExternalSignature":true})
        )
        .unwrap_err(),
        "ALREADY_SIGNED"
    );
    assert_eq!(
        pay(g, "payment_get", json!({"operationId":op_a})).unwrap()["state"]["phase"],
        "ready"
    );

    // Local Bonsai signing with a seed for this call only.
    let b = propose(g, "1000000").unwrap();
    let op_b = b["operationId"].as_str().unwrap().to_owned();
    let sign = || -> Value {
        serde_json::from_str(
            &crate::wallet::pq_operation_sign_bonsai(
                g,
                &json!({"operationId":op_b}).to_string(),
                WORDS.as_bytes().to_vec(),
                vec![],
            )
            .unwrap(),
        )
        .unwrap()
    };
    let signed = sign();
    assert_eq!(sign(), signed);
    // Ironwood signing authority is refused for a Bonsai-funded operation.
    assert_eq!(
        crate::wallet::pq_operation_sign(g, &json!({"operationId":op_b}).to_string(), 0)
            .unwrap_err(),
        "ROLE_PRECONDITION"
    );

    // Backfill of signed payments: B as stored, A as a historical row without its request.
    crate::wallet::storage_close(g).unwrap();
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        let a_hex = op_a.as_str().unwrap();
        let payment_a: Vec<u8> = conn
            .query_row(
                &format!("SELECT payment FROM ext_wallet_pq_operations WHERE operation=X'{a_hex}'"),
                [],
                |r| r.get(0),
            )
            .unwrap();
        let mut batch = String::from("PRAGMA foreign_keys=OFF;");
        for op in [a_hex, op_b.as_str()] {
            batch += &format!(
                "DELETE FROM ext_wallet_finalized WHERE operation=X'{op}'; DELETE FROM ext_wallet_pq_operations WHERE operation=X'{op}'; DELETE FROM ext_wallet_proposals WHERE operation=X'{op}';"
            );
        }
        conn.execute_batch(&batch).unwrap();
        // As upstream's key-path-reset migration leaves it: signed, request discarded.
        conn.execute(
            "UPDATE pq_transparent_proposals SET envelope=x'' WHERE id=?1",
            [payment_a],
        )
        .unwrap();
    }
    let g = crate::wallet::initialize_path(&path, "zcash-js-network/3", &nu8_params(), &[3; 32])
        .unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    let mut rows = conn
        .prepare("SELECT lower(hex(o.operation)),o.route,o.exposure,json_extract(o.review,'$.restricted'),json_extract(o.review,'$.routeKnown'),(SELECT lower(hex(txid)) FROM ext_wallet_finalized f WHERE f.operation=o.operation AND f.source=1) FROM ext_wallet_pq_operations o")
        .unwrap()
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, r.get::<_, Option<String>>(5)?)))
        .unwrap()
        .collect::<std::result::Result<Vec<_>, _>>()
        .unwrap();
    rows.sort_by_key(|r| r.4);
    assert_eq!(rows.len(), 2, "{rows:?}");
    // Historical: best-known route (reserved coins: Bonsai funding), restricted, still signed.
    assert_eq!(
        (rows[0].1.as_str(), rows[0].2, rows[0].3, rows[0].4),
        ("bonsai-bonsai", 2, 1, 0)
    );
    assert!(rows[0].5.is_some());
    // Stored: route from the request, unknown exposure, the same signed transaction.
    assert_eq!(
        (rows[1].1.as_str(), rows[1].2, rows[1].3, rows[1].4),
        ("bonsai-bonsai", 2, 0, 1)
    );
    let state = pay(g, "payment_get", json!({"operationId":rows[1].0})).unwrap();
    assert_eq!(state["state"]["phase"], "ready");
    assert_eq!(state["state"]["steps"][0]["txid"], signed["txid"]);
    let historical = pay(g, "payment_get", json!({"operationId":rows[0].0})).unwrap();
    assert_eq!(historical["state"]["pq"]["restricted"], true);
    // Both signed payments are held, so the account cannot be removed.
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

/// A payment made through the legacy `pq_send_*` commands joins the one journal: once
/// backfill associates it (on reopen), the legacy commands act as the operation's commands,
/// so they can never leave the engine signed while the journal shows it unsigned. Its
/// backfilled review names no effects, so it can be cancelled but not authorized. A
/// payment signed through the legacy path before association gets its finalized step.
#[test]
fn pq_operation_legacy_payment_joins_the_journal() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-legacy-{}.db", uuid::Uuid::new_v4());
    let (g, account) = bonsai_funded(&path);
    let confirmations = json!({"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false});
    let legacy = |g: u32, op: &str, v: Value| {
        crate::wallet::pq_send_call(g, op, &v.to_string())
            .map(|s| serde_json::from_str::<Value>(&s).unwrap())
    };
    let sign = |g: u32, id: &Value| {
        crate::wallet::pq_send_sign(
            g,
            &json!({"paymentId":id,"funding":[]}).to_string(),
            WORDS.as_bytes().to_vec(),
            vec![],
        )
    };
    let propose = |g: u32| {
        legacy(
            g,
            "propose",
            json!({"accountId":account,"to":bonsai_address(),"amount":"1000000","confirmations":confirmations}),
        )
        .unwrap()["paymentId"]
            .clone()
    };
    let unsigned = propose(g);
    crate::wallet::storage_close(g).unwrap();
    let g = crate::wallet::initialize_path(&path, "zcash-js-network/3", &nu8_params(), &[3; 32])
        .unwrap();
    let operation_of = |id: &Value| -> String {
        let conn = rusqlite::Connection::open(&path).unwrap();
        let uuid = uuid::Uuid::parse_str(id.as_str().unwrap()).unwrap();
        conn.query_row(
            "SELECT lower(hex(operation)) FROM ext_wallet_pq_operations WHERE payment=?1",
            [uuid.as_bytes().to_vec()],
            |r| r.get(0),
        )
        .unwrap()
    };
    let op = operation_of(&unsigned);
    // Associated and unsigned: unknown exposure, restricted, nothing to authorize.
    let state = pay(g, "payment_get", json!({"operationId":op})).unwrap();
    assert_eq!(state["state"]["pq"]["restricted"], true);
    assert_eq!(
        sign(g, &unsigned).unwrap_err(),
        "ROLE_PRECONDITION",
        "a legacy sign of a journal payment runs as the operation's sign"
    );
    assert_eq!(
        legacy(g, "export", json!({"paymentId":unsigned})).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    assert_eq!(
        legacy(g, "broadcast", json!({"paymentId":unsigned,"replies":{}})).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    let state = pay(g, "payment_get", json!({"operationId":op})).unwrap();
    assert!(state["state"]["steps"][0]["txid"].is_null());
    assert_eq!(
        state["state"]["pq"]["engine"]["signed"], false,
        "the engine and the journal agree"
    );
    // A legacy cancel of a request that may have left the wallet (unknown exposure) needs
    // the caller's own confirmation, as `pq_cancel` does (#455 I12); then it records the
    // abandonment.
    assert_eq!(
        legacy(g, "cancel", json!({"paymentId":unsigned})).unwrap_err(),
        "CONFIRMATION_REQUIRED"
    );
    assert_ne!(
        pay(g, "payment_get", json!({"operationId":op})).unwrap()["state"]["phase"],
        "abandoned"
    );
    assert_eq!(
        legacy(
            g,
            "cancel",
            json!({"paymentId":unsigned,"confirmNoExternalSignature":true})
        )
        .unwrap()["cancelled"],
        true
    );
    assert_eq!(
        pay(g, "payment_get", json!({"operationId":op})).unwrap()["state"]["phase"],
        "abandoned"
    );
    // Signed outside the journal (an older binary): reopen reconciles the finalized step
    // from the engine's facts.
    let b = pq(
        g,
        "pq_propose",
        json!({"revision":revision(g),"accountId":account,"to":bonsai_address(),
        "amount":"1000000","funding":"bonsai","allowBonsaiRecipient":true,"confirmations":confirmations}),
    )
    .unwrap();
    let op_b = b["operationId"].as_str().unwrap().to_owned();
    let signed: Value = serde_json::from_str(
        &crate::wallet::pq_operation_sign_bonsai(
            g,
            &json!({"operationId":op_b}).to_string(),
            WORDS.as_bytes().to_vec(),
            vec![],
        )
        .unwrap(),
    )
    .unwrap();
    crate::wallet::storage_close(g).unwrap();
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(&format!(
            "DELETE FROM ext_wallet_finalized WHERE operation=X'{op_b}'"
        ))
        .unwrap();
    let g = crate::wallet::initialize_path(&path, "zcash-js-network/3", &nu8_params(), &[3; 32])
        .unwrap();
    let state = pay(g, "payment_get", json!({"operationId":op_b})).unwrap();
    assert_eq!(state["state"]["phase"], "ready");
    assert_eq!(state["state"]["steps"][0]["txid"], signed["txid"]);
    // Broadcast by the legacy payment id: resolve it to its operation and admit through
    // pq_broadcast, so the one journal records exactly one attempt.
    let payment_b: Vec<u8> = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row(
            &format!("SELECT payment FROM ext_wallet_pq_operations WHERE operation=X'{op_b}'"),
            [],
            |r| r.get(0),
        )
        .unwrap();
    let legacy_id = json!(uuid::Uuid::from_slice(&payment_b).unwrap().to_string());
    assert_eq!(
        legacy(g, "broadcast", json!({"paymentId":legacy_id,"replies":{}})).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    let resolved = pq(g, "pq_payment_operation", json!({"paymentId":legacy_id})).unwrap();
    assert_eq!(resolved["operationId"], json!(op_b));
    assert_eq!(
        pq(
            g,
            "pq_payment_operation",
            json!({"paymentId":uuid::Uuid::nil().to_string()})
        )
        .unwrap(),
        Value::Null
    );
    let ready = admit(g, &op_b, &path, &bonsai_funding(&path), 1000);
    assert_eq!(ready["txid"], signed["txid"]);
    assert_eq!(
        count(
            &path,
            &format!("SELECT count(*) FROM ext_wallet_attempts WHERE operation=X'{op_b}'")
        ),
        1
    );
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// Admits a signed operation through engine broadcast admission over synthetic index
/// answers at tip 40000 (bounded rounds), returning the ready reply.
fn admit(g: u32, operation: &str, path: &str, funding: &[(String, String)], at: u64) -> Value {
    let out = admit_with(g, operation, path, funding, at, &|_| {});
    assert_eq!(out["status"], "ready", "{out}");
    out
}

/// [`admit`] with the begin request adjusted by `adjust`; returns the native answer
/// (`null` when the payment is not eligible, as automatic recovery may be).
fn admit_with(
    g: u32,
    operation: &str,
    path: &str,
    funding: &[(String, String)],
    at: u64,
    adjust: &dyn Fn(&mut Value),
) -> Value {
    let started =
        format!("SELECT count(*) FROM ext_wallet_attempts WHERE operation=X'{operation}'");
    let before = count(path, &started);
    let observed = pay(g, "payment_observe", json!({"operationId":operation,"stepIndex":0,"wallTimeMs":at,
        "observation":{"sourceId":"fixture","observedAt":"2026-12-13T00:00:00.000Z",
        "txid":pay(g,"payment_get",json!({"operationId":operation})).unwrap()["state"]["steps"][0]["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":40000,"hash":"08".repeat(32)},"priorInclusion":null}})).unwrap();
    let begin = json!({"operationId":operation,"stepIndex":0,"sourceId":"fixture","routeBinding":null,"mode":"explicit",
        "origin":"broadcast","wallTimeMs":at,"monotonicElapsedMs":0,"observationSequence":observed["observationSequence"],"maximum":2097152});
    let mut begin = begin;
    adjust(&mut begin);
    let block = |h: u64| json!({"height":h,"hash":index_hash(h),"prevHash":index_hash(h-1)});
    let mut replies = serde_json::Map::new();
    for _ in 0..16 {
        let mut input = begin.clone();
        input["replies"] = Value::Object(replies.clone());
        let out = pq(g, "pq_broadcast", input).unwrap();
        if out.is_null() || out["status"] == "ready" {
            return out;
        }
        assert_eq!(out["status"], "needs", "{out}");
        assert_eq!(count(path, &started), before, "no attempt before admission");
        for r in out["requests"].as_array().unwrap() {
            let answer = match r["method"].as_str().unwrap() {
                "getLightdInfo" => json!({"pqTransparentSupport":true,"chainName":"regtest"}),
                "getLatestBlock" => json!({"height":40000,"hash":"08".repeat(32)}),
                "getBlock" => block(r["height"].as_u64().unwrap()),
                "getTransaction" => {
                    let (_, data) = funding
                        .iter()
                        .find(|(id, _)| json!(id) == r["txid"])
                        .unwrap_or_else(|| panic!("unexpected tx {r}"));
                    json!({"data":data,"height":40000})
                }
                m => panic!("unexpected {m}: {r}"),
            };
            replies.insert(r["id"].as_str().unwrap().to_owned(), answer);
        }
    }
    panic!("admission did not complete")
}

/// The central round trip through the SDK operations: Ironwood funds pay the account's own
/// Bonsai key; the wallet is reopened; the received Bonsai coin pays back to the account's
/// own Ironwood address, with the Ironwood output proof made at signing, and is admitted
/// for broadcast.
#[test]
fn pq_operation_ironwood_bonsai_ironwood_spend_back() {
    use zcash_keys::keys::{ReceiverRequirement, UnifiedAddressRequest};
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-spendback-{}.db", uuid::Uuid::new_v4());
    let (g, account, token) = funded(&path);
    let params = nu8_params();
    let p = crate::Document::parse(&params).unwrap();
    let seed = crate::wallet::pq_address::seed_from_mnemonic(
        secrecy::SecretVec::new(WORDS.into()),
        secrecy::SecretVec::new(vec![]),
    )
    .unwrap();
    let ours = crate::wallet::pq_send::tests::bonsai_coin(&seed, 0, 1)
        .1
        .address();
    let confirmations = json!({"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false});

    // 1. Ironwood -> own Bonsai key.
    let out = pq(g, "pq_propose", json!({"revision":revision(g),"accountId":account,"to":ours,
        "amount":"2000000","funding":"ironwood","allowBonsaiRecipient":true,"confirmations":confirmations}))
    .unwrap();
    assert_eq!(out["route"], "ironwood-bonsai");
    let op1 = out["operationId"].as_str().unwrap().to_owned();
    let signed: Value = serde_json::from_str(
        &crate::wallet::pq_operation_sign(g, &json!({"operationId":op1}).to_string(), token)
            .unwrap(),
    )
    .unwrap();
    let ready = admit(g, &op1, &path, &[], 1000);
    assert_eq!(ready["txid"], signed["txid"]);
    let tx1 = ready["bytes"].as_str().unwrap().to_owned();

    // 2. Reopen in the middle: the journal and engine state survive.
    crate::wallet::storage_close(g).unwrap();
    let g = crate::wallet::initialize_path(&path, "zcash-js-network/3", &params, &[3; 32]).unwrap();
    assert_eq!(
        pay(g, "payment_get", json!({"operationId":op1})).unwrap()["state"]["phase"],
        "observing"
    );
    // The account provisions its Bonsai keys (initial discovery still pending), then the
    // mined payment arrives at its first key through discovery.
    assert_eq!(
        crate::wallet::pq_address_call(
            g,
            &json!({"accountId":account}).to_string(),
            WORDS.as_bytes().to_vec(),
            vec![],
        )
        .unwrap_err(),
        "SYNC_REQUIRED"
    );
    discover(g, &account, &ours, &[(tx1.clone(), 40000)]);

    // 3. Bonsai -> own Ironwood address.
    let key = UnifiedSpendingKey::from_seed(
        &p,
        &bip39::Mnemonic::parse(WORDS).unwrap().to_seed(""),
        zip32::AccountId::ZERO,
    )
    .unwrap()
    .to_unified_full_viewing_key();
    let (back, _) = key
        .default_address(
            UnifiedAddressRequest::custom(
                ReceiverRequirement::Require,
                ReceiverRequirement::Omit,
                ReceiverRequirement::Omit,
            )
            .unwrap(),
        )
        .unwrap();
    let out = pq(
        g,
        "pq_propose",
        json!({"revision":revision(g),"accountId":account,"to":back.encode(&p),
        "amount":"1000000","funding":"bonsai","confirmations":confirmations}),
    )
    .unwrap();
    assert_eq!(out["route"], "bonsai-ironwood");
    let op2 = out["operationId"].as_str().unwrap().to_owned();
    let signed: Value = serde_json::from_str(
        &crate::wallet::pq_operation_sign_bonsai(
            g,
            &json!({"operationId":op2}).to_string(),
            WORDS.as_bytes().to_vec(),
            vec![],
        )
        .unwrap(),
    )
    .unwrap();
    let txid1 = zcash_primitives::transaction::Transaction::read(
        &hex::decode(&tx1).unwrap()[..],
        zcash_protocol::consensus::BranchId::Nu8,
    )
    .unwrap()
    .txid()
    .to_string();
    let ready = admit(g, &op2, &path, &[(txid1, tx1)], 1000);
    assert_eq!(ready["txid"], signed["txid"]);
    let bytes = hex::decode(ready["bytes"].as_str().unwrap()).unwrap();
    let tx = zcash_primitives::transaction::Transaction::read(
        &bytes[..],
        zcash_protocol::consensus::BranchId::Nu8,
    )
    .unwrap();
    assert_eq!(tx.txid().to_string(), signed["txid"].as_str().unwrap());
    assert_eq!(
        pay(g, "payment_get", json!({"operationId":op2})).unwrap()["state"]["phase"],
        "observing"
    );
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// Export applies the funding checks signing and import apply: without the retained
/// funding transactions it is refused and the request never counts as exposed.
#[test]
fn pq_operation_export_requires_funding_evidence() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-export-{}.db", uuid::Uuid::new_v4());
    let (g, account) = bonsai_funded(&path);
    let out = pq(
        g,
        "pq_propose",
        json!({"revision":revision(g),"accountId":account,"to":bonsai_address(),"amount":"1000000",
        "funding":"bonsai","allowBonsaiRecipient":true,
        "confirmations":{"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false}}),
    )
    .unwrap();
    let op = out["operationId"].as_str().unwrap().to_owned();
    // Fixture: the engine loses its retained copies of the funding transactions.
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch("PRAGMA foreign_keys=OFF; DELETE FROM pq_transparent_transactions;")
        .unwrap();
    assert_eq!(
        pq(g, "pq_export", json!({"operationId":op})).unwrap_err(),
        "FUNDING_EVIDENCE_REQUIRED"
    );
    let state = pay(g, "payment_get", json!({"operationId":op})).unwrap();
    assert_eq!(state["state"]["pq"]["exposure"], "none");
    assert_eq!(state["state"]["phase"], "proposed");
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// An unsigned payment whose engine hold lapsed is terminal (it can no longer be signed or
/// sent) while the engine still keeps it: a rewind could revive it, so it stays recoverable.
#[test]
fn pq_operation_lapsed_hold_is_terminal_but_recoverable() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-lapsed-{}.db", uuid::Uuid::new_v4());
    let (g, account) = bonsai_funded(&path);
    let out = pq(
        g,
        "pq_propose",
        json!({"revision":revision(g),"accountId":account,"to":bonsai_address(),"amount":"1000000",
        "funding":"bonsai","allowBonsaiRecipient":true,
        "confirmations":{"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false}}),
    )
    .unwrap();
    let op = out["operationId"].as_str().unwrap().to_owned();
    let state = pay(g, "payment_get", json!({"operationId":op})).unwrap();
    assert_eq!(
        state["state"]["missing"],
        json!(["authority", "finalizedBytes"])
    );
    assert_eq!(state["state"]["pq"]["expired"], false);
    // Fixture: the payment's expiry passes (the engine's hold rule reads it).
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(&format!(
            "UPDATE pq_transparent_proposals SET expiry_height=39000 WHERE id=(SELECT payment FROM ext_wallet_pq_operations WHERE operation=X'{op}')"
        ))
        .unwrap();
    let state = pay(g, "payment_get", json!({"operationId":op})).unwrap();
    assert_eq!(state["state"]["pq"]["engine"]["holdActive"], false);
    assert_eq!(state["state"]["phase"], "abandoned");
    assert_eq!(state["state"]["missing"], json!([]));
    assert_eq!(state["state"]["pq"]["expired"], true);
    assert_eq!(state["state"]["pq"]["recoverable"], true);
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// PQ proposals use the shared idempotency rules: a key replays its operation, a lookup
/// needs no revision, and an abandoned operation is terminal for both (as ordinary ones
/// are: `payment_abandon_keeps_idempotency_terminal`).
#[test]
fn pq_operation_idempotency_is_terminal_after_cancel() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-idem-{}.db", uuid::Uuid::new_v4());
    let (g, account) = bonsai_funded(&path);
    let input = json!({"revision":revision(g),"accountId":account,"to":bonsai_address(),"amount":"1000000",
        "funding":"bonsai","allowBonsaiRecipient":true,"idempotencyKey":"pq-abandoned",
        "confirmations":{"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false}});
    let mut lookup = input.clone();
    lookup.as_object_mut().unwrap().remove("revision");
    assert_eq!(
        pq(g, "pq_lookup_intent", lookup.clone()).unwrap(),
        Value::Null
    );
    let plan = pq(g, "pq_propose", input.clone()).unwrap();
    // A replay with a stale revision returns what was committed.
    assert_eq!(pq(g, "pq_propose", input.clone()).unwrap(), plan);
    assert_eq!(pq(g, "pq_lookup_intent", lookup.clone()).unwrap(), plan);
    // The same key for other work conflicts.
    let mut other = input.clone();
    other["amount"] = json!("2000000");
    assert_eq!(
        pq(g, "pq_propose", other).unwrap_err(),
        "IDEMPOTENCY_CONFLICT"
    );
    pq(g, "pq_cancel", json!({"operationId":plan["operationId"]})).unwrap();
    assert_eq!(
        pq(g, "pq_propose", input.clone()).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    assert_eq!(
        pq(g, "pq_lookup_intent", lookup).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// A PQ proposal carries the ordinary envelope's identity and fee fields and its effects as
/// step outputs; execution checks a supplied identity; `pq_get` returns the review and the
/// payment envelope.
#[test]
fn pq_operation_proposal_envelope_binds_execution() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-envelope-{}.db", uuid::Uuid::new_v4());
    let (g, account) = bonsai_funded(&path);
    let plan = pq(
        g,
        "pq_propose",
        json!({"revision":revision(g),"accountId":account,"to":bonsai_address(),"amount":"1000000",
        "funding":"bonsai","allowBonsaiRecipient":true,
        "confirmations":{"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false}}),
    )
    .unwrap();
    assert_eq!(plan["proposalId"].as_str().unwrap().len(), 64);
    assert_eq!(plan["totalFee"], plan["fee"]);
    let outputs = plan["steps"][0]["outputs"].as_array().unwrap();
    assert_eq!(outputs[0]["kind"], "payment");
    assert_eq!(outputs[0]["amount"], "1000000");
    assert_eq!(outputs[0]["address"], json!(bonsai_address()));
    let op = plan["operationId"].as_str().unwrap().to_owned();
    let got = pq(g, "pq_get", json!({"operationId":op})).unwrap();
    assert_eq!(got["review"], plan);
    assert_eq!(got["payment"]["state"]["phase"], "proposed");
    let sign = |extra: Value| {
        let mut input = json!({"operationId":op});
        for (k, v) in extra.as_object().unwrap() {
            input[k] = v.clone();
        }
        crate::wallet::pq_operation_sign_bonsai(
            g,
            &input.to_string(),
            WORDS.as_bytes().to_vec(),
            vec![],
        )
    };
    assert_eq!(
        sign(json!({"reviewCommitment":"00".repeat(32)})).unwrap_err(),
        "PCZT_ASSOCIATION_MISMATCH"
    );
    assert_eq!(
        pq(
            g,
            "pq_export",
            json!({"operationId":op,"proposalId":"11".repeat(32)})
        )
        .unwrap_err(),
        "PCZT_ASSOCIATION_MISMATCH"
    );
    sign(json!({"proposalId":plan["proposalId"],"reviewCommitment":plan["reviewCommitment"]}))
        .unwrap();
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// Drafts that end without a transaction: a fee-limit refusal leaves no operation and no
/// engine payment; an exported draft is released only on confirmation; and once nothing
/// is held the account can be removed.
#[test]
fn pq_operation_drafts_end_cleanly_and_release_the_account() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-drafts-{}.db", uuid::Uuid::new_v4());
    let (g, account) = bonsai_funded(&path);
    let input = json!({"revision":revision(g),"accountId":account,"to":bonsai_address(),"amount":"1000000",
        "funding":"bonsai","allowBonsaiRecipient":true,
        "confirmations":{"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false}});
    let mut capped = input.clone();
    capped["maxFee"] = json!("1");
    assert_eq!(
        pq(g, "pq_propose", capped).unwrap_err(),
        "FEE_LIMIT_EXCEEDED"
    );
    assert_eq!(
        count(&path, "SELECT count(*) FROM ext_wallet_pq_operations"),
        0
    );
    assert_eq!(
        count(&path, "SELECT count(*) FROM pq_transparent_proposals"),
        0
    );
    assert_eq!(
        count(
            &path,
            "SELECT count(*) FROM transparent_outpoint_reservations"
        ),
        0
    );

    let mut input = input;
    input["revision"] = revision(g);
    let plan = pq(g, "pq_propose", input).unwrap();
    let op = plan["operationId"].clone();
    pq(g, "pq_export", json!({"operationId":op})).unwrap();
    assert_eq!(
        pq(g, "pq_cancel", json!({"operationId":op})).unwrap_err(),
        "CONFIRMATION_REQUIRED"
    );
    assert_eq!(
        pay(g, "payment_get", json!({"operationId":op})).unwrap()["state"]["phase"],
        "awaitingAuthorization"
    );
    let cancelled = pq(
        g,
        "pq_cancel",
        json!({"operationId":op,"confirmNoExternalSignature":true}),
    )
    .unwrap();
    assert_eq!(cancelled["state"]["phase"], "abandoned");
    assert_eq!(
        count(
            &path,
            "SELECT count(*) FROM transparent_outpoint_reservations"
        ),
        0
    );
    crate::wallet::account_lifecycle_call(
        g,
        "account_remove",
        &json!({"accountId":account,"acknowledge":"deletes-local-history"}).to_string(),
    )
    .unwrap();
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// An Ironwood send-max spends the whole note: no change output.
#[test]
fn pq_operation_ironwood_send_max_has_no_change() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-max-{}.db", uuid::Uuid::new_v4());
    let (g, account, _) = funded(&path);
    let plan = propose(g, &account, "max", json!({})).unwrap();
    assert_eq!(plan["change"]["amount"], "0");
    let fee: u64 = plan["fee"].as_str().unwrap().parse().unwrap();
    let value: u64 = plan["recipientValue"].as_str().unwrap().parse().unwrap();
    assert_eq!(value + fee, 5_000_000);
    let outputs = plan["steps"][0]["outputs"].as_array().unwrap();
    assert_eq!(outputs.len(), 1);
    assert_eq!(outputs[0]["kind"], "payment");
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// The funding transactions discovery retained (txid in display order, raw hex), as an
/// index answers `getTransaction` for them.
fn bonsai_funding(path: &str) -> Vec<(String, String)> {
    let conn = rusqlite::Connection::open(path).unwrap();
    let mut rows = conn
        .prepare("SELECT txid, raw FROM pq_transparent_transactions")
        .unwrap();
    rows.query_map([], |r| {
        Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?))
    })
    .unwrap()
    .map(|r| {
        let (txid, raw) = r.unwrap();
        let txid: [u8; 32] = txid.try_into().unwrap();
        (
            zcash_protocol::TxId::from_bytes(txid).to_string(),
            hex::encode(raw),
        )
    })
    .collect()
}

/// The index changing branches while a receiver's history is read must not yield complete
/// coverage: the block check after the history read is its own request, answered after
/// the history, never the pre-read answer at the same height (B1). A consistent retry
/// completes.
#[test]
fn pq_discovery_refuses_a_branch_change_during_the_history_read() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-disc-moved-{}.db", uuid::Uuid::new_v4());
    let (g, account, _) = funded(&path);
    assert_eq!(
        crate::wallet::pq_address_call(
            g,
            &json!({"accountId":account}).to_string(),
            WORDS.as_bytes().to_vec(),
            vec![],
        )
        .unwrap_err(),
        "SYNC_REQUIRED"
    );
    let seed = crate::wallet::pq_address::seed_from_mnemonic(
        secrecy::SecretVec::new(WORDS.into()),
        secrecy::SecretVec::new(vec![]),
    )
    .unwrap();
    let ours = crate::wallet::pq_send::tests::bonsai_coin(&seed, 0, 1)
        .1
        .address();
    assert_eq!(
        discover_with(g, &account, &ours, &[], true).unwrap_err(),
        "SYNC_REQUIRED"
    );
    let read: Value = serde_json::from_str(
        &crate::wallet::pq_history_call(g, "read", &json!({"accountId":account}).to_string())
            .unwrap(),
    )
    .unwrap();
    assert!(read["balance"].is_null(), "no complete coverage: {read}");
    discover_with(g, &account, &ours, &[], false).unwrap();
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// A locally signed Ironwood-to-Bonsai payment: (generation, account, operation id, txid).
fn signed(path: &str) -> (u32, String, Value, Value) {
    let (g, account, token) = funded(path);
    let op = propose(g, &account, "200000", json!({})).unwrap()["operationId"].clone();
    let signed: Value = serde_json::from_str(
        &crate::wallet::pq_operation_sign(g, &json!({"operationId":op}).to_string(), token)
            .unwrap(),
    )
    .unwrap();
    (g, account, op, signed["txid"].clone())
}

/// B2 for a PQ payment: mined before expiry, it keeps waiting for confirmations past
/// expiry (the journal is shared with ordinary payments).
#[test]
fn pq_operation_mined_payment_waits_past_expiry() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-mined-expiry-{}.db", uuid::Uuid::new_v4());
    let (g, _, op, _) = signed(&path);
    crate::wallet::storage_close(g).unwrap();
    super::pczt_build::mined_payment_waits_past_expiry(
        &path,
        op.as_str().unwrap(),
        "zcash-js-network/3",
        &nu8_params(),
    );
    std::fs::remove_file(&path).ok();
}

/// B3 for a PQ payment: an interrupted start (reconciled to unknown on reopen) is no
/// evidence of dispatch, so automatic recovery refuses it and only an explicit submission
/// follows; once a dispatch is recorded, automatic recovery retries the identical bytes
/// through engine admission.
#[test]
fn pq_operation_interrupted_start_needs_explicit_submission() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-interrupted-{}.db", uuid::Uuid::new_v4());
    let (g, _, op, txid) = signed(&path);
    let op = op.as_str().unwrap().to_owned();
    let route = |b: &mut Value| {
        b["routeBinding"] = json!("01".repeat(32));
        b["policy"] = json!({"maxAttempts":2,"minIntervalMs":100});
    };
    let automatic = |b: &mut Value| {
        route(b);
        b["mode"] = json!("automatic");
        b.as_object_mut().unwrap().remove("origin");
        b["monotonicElapsedMs"] = json!(100);
    };
    let first = admit_with(g, &op, &path, &[], 1000, &route);
    assert_eq!(first["status"], "ready", "{first}");
    crate::wallet::storage_close(g).unwrap();
    let g = crate::wallet::initialize_path(&path, "zcash-js-network/3", &nu8_params(), &[3; 32])
        .unwrap();
    let reconciled = pay(
        g,
        "payment_reconcile",
        json!({"operationId":op,"wallTimeMs":1100}),
    )
    .unwrap();
    assert_eq!(
        reconciled["state"]["steps"][0]["attempts"][0]["outcome"],
        "unknown"
    );
    let attempts = format!("SELECT count(*) FROM ext_wallet_attempts WHERE operation=X'{op}'");
    assert!(
        admit_with(g, &op, &path, &[], 1000000, &automatic).is_null(),
        "an interrupted start is not a dispatch"
    );
    assert_eq!(count(&path, &attempts), 1);
    // Explicit submission may follow; the host dispatches it and cannot learn the outcome.
    let explicit = admit_with(g, &op, &path, &[], 1200, &route);
    assert_eq!(explicit["bytes"], first["bytes"]);
    pay(
        g,
        "payment_attempt_finish",
        json!({"operationId":op,"attemptId":explicit["attemptId"],
        "outcome":"unknown","wallTimeMs":1300}),
    )
    .unwrap();
    // A genuine dispatch: automatic recovery retries the identical bytes through admission.
    let retry = admit_with(g, &op, &path, &[], 1000000, &automatic);
    assert_eq!(retry["status"], "ready", "{retry}");
    assert_eq!(retry["bytes"], first["bytes"]);
    assert_eq!(retry["txid"], txid);
    assert_eq!(count(&path, &format!("{attempts} AND automatic=1")), 1);
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// #455 B8: an ordinary Ironwood-only payment executes through the fused memory signer with
/// no Sapling proving assets at all, while a Sapling-spending plan still demands them.
#[test]
fn fused_ironwood_only_send_needs_no_sapling_assets() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/fused-ironwood-no-sapling.sqlite");
    let _ = std::fs::remove_file(&path);
    let (g, account, token) = funded(&path);
    let to = call(g,"address_next",json!({"accountId":account,"request":{"format":"unified","transparent":"omit","sapling":"omit","ironwood":"require"}})).unwrap();
    let propose = |pool: &str| -> Value {
        let input = json!({"revision":revision(g),"accountId":account,"payments":[{"to":to["address"],"amount":"10000"}],
            "policy":{"spendPools":[pool],"transparent":"disallow","changePool":"ironwood","feeRule":"zip317-standard","confirmations":{"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false},"expiry":{"kind":"offset","blocks":40},"lockExpiryBlocks":20}});
        serde_json::from_str(
            &crate::wallet::proposal::proposal_call(g, "proposal_create", &input.to_string())
                .unwrap(),
        )
        .unwrap()
    };
    let send = |plan: &Value| {
        crate::wallet::fused_send::fused_send_call(
            g,
            plan["operationId"].as_str().unwrap(),
            plan["proposalId"].as_str().unwrap(),
            plan["reviewCommitment"].as_str().unwrap(),
            token,
            &[],
            &[],
            4194304,
        )
    };
    // Sapling work still requires the parameters: refused before anything is built.
    let sapling = propose("sapling");
    assert_eq!(send(&sapling).unwrap_err(), "PROVING_MATERIAL_REQUIRED");
    pay(
        g,
        "payment_abandon",
        json!({"operationId":sapling["operationId"]}),
    )
    .unwrap();
    let ironwood = propose("ironwood");
    let result: Value = serde_json::from_str(&send(&ironwood).unwrap()).unwrap();
    let txs = result["transactions"].as_array().unwrap();
    assert_eq!(txs.len(), 1);
    let bytes = hex::decode(txs[0]["bytes"].as_str().unwrap()).unwrap();
    let p = crate::Document::parse(&nu8_params()).unwrap();
    let branch = zcash_protocol::consensus::BranchId::for_height(&p, 40001.into());
    let tx = zcash_primitives::transaction::Transaction::read(&bytes[..], branch).unwrap();
    assert!(tx.sapling_bundle().is_none());
    assert!(
        tx.ironwood_bundle()
            .is_some_and(|b| !b.actions().is_empty())
    );
    crate::wallet::storage_close(g).unwrap();
}

/// #455 I10: a Bonsai-funded proposal takes discovery's account precondition, so an account
/// that cannot hold PQ keys is unsupported, never told to run the sync that refuses it.
#[test]
fn pq_operation_bonsai_funding_refuses_an_account_without_pq_keys() {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/pq-op-viewing-{}.db", uuid::Uuid::new_v4());
    let (g, _, _) = funded(&path);
    let params = nu8_params();
    let p = crate::Document::parse(&params).unwrap();
    let key = UnifiedSpendingKey::from_seed(&p, &[9; 32], zip32::AccountId::ZERO)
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
    let viewing = call(
        g,
        "account_import",
        json!({"viewingKey":key.encode(&p).unwrap(),"birthday":birthday}),
    )
    .unwrap();
    let confirmations = json!({"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false});
    assert_eq!(
        pq(
            g,
            "pq_propose",
            json!({"revision":revision(g),"accountId":viewing["id"],"to":bonsai_address(),
            "amount":"1000","funding":"bonsai","allowBonsaiRecipient":true,"confirmations":confirmations}),
        )
        .unwrap_err(),
        "SIGNER_CAPABILITY_MISMATCH"
    );
    crate::wallet::storage_close(g).unwrap();
    std::fs::remove_file(&path).ok();
}

/// #482: each post-quantum route's quoted fee is exactly the fee its finalized v7
/// transaction states (ZIP 2002), as the pinned Common's `zip317::FeeRule::standard()`
/// computes it, with and without change, and `maxFee` bounds that quote exactly: no flat
/// override. With `ZAKURA_FEE_FIXTURE` set, the finalized transactions are written there
/// as JSON for the Zakura relay policy check (bindings/tests/zakura-fee).
#[test]
fn pq_fee_quotes_are_the_finalized_fees() {
    use zcash_keys::keys::{ReceiverRequirement, UnifiedAddressRequest};
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let confirmations = json!({"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false});
    let p = crate::Document::parse(&nu8_params()).unwrap();
    let ironwood = UnifiedSpendingKey::from_seed(
        &p,
        &bip39::Mnemonic::parse(WORDS).unwrap().to_seed(""),
        zip32::AccountId::ZERO,
    )
    .unwrap()
    .to_unified_full_viewing_key()
    .default_address(
        UnifiedAddressRequest::custom(
            ReceiverRequirement::Require,
            ReceiverRequirement::Omit,
            ReceiverRequirement::Omit,
        )
        .unwrap(),
    )
    .unwrap()
    .0
    .encode(&p);
    let mut fixtures = vec![];
    for (name, bonsai, to, amount) in [
        ("ironwood-bonsai-change", false, bonsai_address(), "2000000"),
        ("ironwood-bonsai-max", false, bonsai_address(), "max"),
        ("bonsai-bonsai-change", true, bonsai_address(), "1000000"),
        ("bonsai-bonsai-max", true, bonsai_address(), "max"),
        ("bonsai-ironwood-change", true, ironwood.clone(), "1000000"),
    ] {
        let path = format!("{root}/pq-fee-{name}-{}.db", uuid::Uuid::new_v4());
        let (g, account, token) = if bonsai {
            let (g, account) = bonsai_funded(&path);
            (g, account, None)
        } else {
            let (g, account, token) = funded(&path);
            (g, account, Some(token))
        };
        let propose = |max_fee: Option<u64>| {
            let mut input = json!({"revision":revision(g),"accountId":account,"to":to,"amount":amount,
                "funding":if bonsai {"bonsai"} else {"ironwood"},"confirmations":confirmations});
            if to != ironwood {
                input["allowBonsaiRecipient"] = json!(true);
            }
            if let Some(max) = max_fee {
                input["maxFee"] = json!(max.to_string());
            }
            pq(g, "pq_propose", input)
        };
        let first = propose(None).unwrap();
        let fee: u64 = first["fee"].as_str().unwrap().parse().unwrap();
        let change: u64 = first["change"]["amount"].as_str().unwrap().parse().unwrap();
        assert_eq!(change == 0, amount == "max", "{name}: {first}");
        pq(g, "pq_cancel", json!({"operationId":first["operationId"]})).unwrap();
        assert_eq!(
            propose(Some(fee - 1)).unwrap_err(),
            "FEE_LIMIT_EXCEEDED",
            "{name}"
        );
        let plan = propose(Some(fee)).unwrap();
        assert_eq!(plan["fee"], first["fee"], "{name}: the cap never reprices");
        let op = plan["operationId"].as_str().unwrap().to_owned();
        let signed: Value = serde_json::from_str(
            &match token {
                Some(token) => crate::wallet::pq_operation_sign(
                    g,
                    &json!({"operationId":op}).to_string(),
                    token,
                ),
                None => crate::wallet::pq_operation_sign_bonsai(
                    g,
                    &json!({"operationId":op}).to_string(),
                    WORDS.as_bytes().to_vec(),
                    vec![],
                ),
            }
            .unwrap(),
        )
        .unwrap();
        let funding = if bonsai {
            bonsai_funding(&path)
        } else {
            vec![]
        };
        let ready = admit(g, &op, &path, &funding, 1000);
        assert_eq!(ready["txid"], signed["txid"]);
        let bytes = hex::decode(ready["bytes"].as_str().unwrap()).unwrap();
        let tx = zcash_primitives::transaction::Transaction::read(
            &bytes[..],
            zcash_protocol::consensus::BranchId::Nu8,
        )
        .unwrap();
        let paid = tx
            .fee_paid(
                |_| -> std::result::Result<_, zcash_protocol::value::BalanceError> { Ok(None) },
            )
            .unwrap()
            .unwrap();
        assert_eq!(u64::from(paid), fee, "{name}: finalized fee is the quote");
        fixtures.push(
            json!({"name":name,"route":plan["route"],"quotedFee":fee.to_string(),
            "change":change.to_string(),"txid":ready["txid"],"bytes":ready["bytes"]}),
        );
        crate::wallet::storage_close(g).unwrap();
        if let Some(token) = token {
            crate::wallet::signer::signer_release(token).unwrap();
        }
        std::fs::remove_file(&path).ok();
    }
    if let Ok(out) = std::env::var("ZAKURA_FEE_FIXTURE") {
        std::fs::write(out, serde_json::to_string_pretty(&fixtures).unwrap()).unwrap();
    }
}

/// Engine broadcast admission of a signed operation over synthetic index answers whose
/// latest block is `latest(request id)`, returning the native answer or failure. The
/// observation is the wallet's own scanned tip, `own`.
fn admit_against(
    g: u32,
    operation: &str,
    funding: &[(String, String)],
    at: u64,
    own: u64,
    latest: &dyn Fn(&str) -> u64,
) -> std::result::Result<Value, String> {
    let observed = pay(g, "payment_observe", json!({"operationId":operation,"stepIndex":0,"wallTimeMs":at,
        "observation":{"sourceId":"fixture","observedAt":"2026-12-17T00:00:00.000Z",
        "txid":pay(g,"payment_get",json!({"operationId":operation})).unwrap()["state"]["steps"][0]["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":own,"hash":index_hash(own)},"priorInclusion":null}})).unwrap();
    let begin = json!({"operationId":operation,"stepIndex":0,"sourceId":"fixture","routeBinding":null,"mode":"explicit",
        "origin":"broadcast","wallTimeMs":at,"monotonicElapsedMs":0,"observationSequence":observed["observationSequence"],"maximum":2097152});
    let block = |h: u64| json!({"height":h,"hash":index_hash(h),"prevHash":index_hash(h-1)});
    let mut replies = serde_json::Map::new();
    for _ in 0..16 {
        let mut input = begin.clone();
        input["replies"] = Value::Object(replies.clone());
        let out = pq(g, "pq_broadcast", input)?;
        if out.is_null() || out["status"] == "ready" {
            return Ok(out);
        }
        assert_eq!(out["status"], "needs", "{out}");
        for r in out["requests"].as_array().unwrap() {
            let id = r["id"].as_str().unwrap();
            let answer = match r["method"].as_str().unwrap() {
                "getLightdInfo" => json!({"pqTransparentSupport":true,"chainName":"regtest"}),
                "getLatestBlock" => {
                    let h = latest(id);
                    json!({"height":h,"hash":index_hash(h)})
                }
                "getBlock" => block(r["height"].as_u64().unwrap()),
                "getTransaction" => {
                    let (_, data) = funding
                        .iter()
                        .find(|(txid, _)| json!(txid) == r["txid"])
                        .unwrap_or_else(|| panic!("unexpected tx {r}"));
                    json!({"data":data,"height":39999})
                }
                m => panic!("unexpected {m}: {r}"),
            };
            replies.insert(id.to_owned(), answer);
        }
    }
    panic!("admission did not complete")
}

/// Admission needs the index tip to be the wallet's own chain tip and the sender's discovery
/// complete at exactly that tip (wallet-libraries `checked_discovery`); a stable tip is
/// admitted in `pq_fee_quotes_are_the_finalized_fees` and the spend-back round trip.
/// #481 at the native layer, for both Bonsai-funded routes: a signed payment whose sender
/// discovery covers 40000 is refused before any attempt while the index is behind, one
/// block ahead, moving during admission, or once only the ordinary scan has caught up, with
/// its exact bytes, ready phase and
/// reservations kept. It reopens without signing material unchanged; once discovery is
/// explicitly refreshed to the index tip, the same exact bytes are admitted once.
#[test]
fn pq_bonsai_funded_admission_requires_current_sender_discovery() {
    use zcash_keys::keys::{ReceiverRequirement, UnifiedAddressRequest};
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let params = nu8_params();
    let p = crate::Document::parse(&params).unwrap();
    let seed = crate::wallet::pq_address::seed_from_mnemonic(
        secrecy::SecretVec::new(WORDS.into()),
        secrecy::SecretVec::new(vec![]),
    )
    .unwrap();
    let ours = crate::wallet::pq_send::tests::bonsai_coin(&seed, 0, 1)
        .1
        .address();
    let ironwood = UnifiedSpendingKey::from_seed(
        &p,
        &bip39::Mnemonic::parse(WORDS).unwrap().to_seed(""),
        zip32::AccountId::ZERO,
    )
    .unwrap()
    .to_unified_full_viewing_key()
    .default_address(
        UnifiedAddressRequest::custom(
            ReceiverRequirement::Require,
            ReceiverRequirement::Omit,
            ReceiverRequirement::Omit,
        )
        .unwrap(),
    )
    .unwrap()
    .0
    .encode(&p);
    let confirmations = json!({"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":false});
    for (route, to) in [
        ("bonsai-bonsai", bonsai_address()),
        ("bonsai-ironwood", ironwood),
    ] {
        let path = format!("{root}/pq-481-{route}-{}.db", uuid::Uuid::new_v4());
        let (g, account, prior) = bonsai_funded_chain(&path);
        let mut input = json!({"revision":revision(g),"accountId":account,"to":to,"amount":"400000",
            "funding":"bonsai","confirmations":confirmations});
        if route == "bonsai-bonsai" {
            input["allowBonsaiRecipient"] = json!(true);
        }
        let plan = pq(g, "pq_propose", input).unwrap();
        assert_eq!(plan["route"], route);
        let op = plan["operationId"].as_str().unwrap().to_owned();
        let signed: Value = serde_json::from_str(
            &crate::wallet::pq_operation_sign_bonsai(
                g,
                &json!({"operationId":op}).to_string(),
                WORDS.as_bytes().to_vec(),
                vec![],
            )
            .unwrap(),
        )
        .unwrap();
        let funding = bonsai_funding(&path);
        let attempts = format!("SELECT count(*) FROM ext_wallet_attempts WHERE operation=X'{op}'");
        let reserved = "SELECT count(*) FROM transparent_outpoint_reservations";
        let held = count(&path, reserved);
        assert!(held > 0);
        let step = |g: u32| {
            let state = pay(g, "payment_get", json!({"operationId":op})).unwrap();
            (
                state["state"]["phase"].clone(),
                state["state"]["steps"][0]["txid"].clone(),
            )
        };
        assert_eq!(step(g), (json!("ready"), signed["txid"].clone()));
        // Index lag, one-block advance, and movement between the engine's two reads.
        for (case, latest) in [
            ("index lag", &(|_: &str| 39_999u64) as &dyn Fn(&str) -> u64),
            ("one-block advance", &|_: &str| 40_001),
            ("repeated movement", &|id: &str| {
                if id == "latest" { 40_001 } else { 40_002 }
            }),
        ] {
            let refused = admit_against(g, &op, &funding, 1000, 40_000, latest);
            assert_eq!(
                refused.as_ref().map_err(String::as_str),
                Err("SYNC_REQUIRED"),
                "{route} {case}: {refused:?}"
            );
            assert_eq!(count(&path, &attempts), 0, "{route} {case}: no attempt");
            assert_eq!(
                count(&path, reserved),
                held,
                "{route} {case}: reservations kept"
            );
            assert_eq!(step(g), (json!("ready"), signed["txid"].clone()));
        }
        // The ordinary scan reaches 40001 while sender discovery stays at 40000, and the
        // wallet is reopened without signing material: the same ready step.
        scan_one_more(g, &prior);
        crate::wallet::storage_close(g).unwrap();
        let g =
            crate::wallet::initialize_path(&path, "zcash-js-network/3", &params, &[3; 32]).unwrap();
        assert_eq!(step(g), (json!("ready"), signed["txid"].clone()));
        // Ordinary catch-up is not sender discovery (the live #481 trace): still refused.
        assert_eq!(
            admit_against(g, &op, &funding, 2000, 40_001, &|_| 40_001).unwrap_err(),
            "SYNC_REQUIRED"
        );
        assert_eq!(count(&path, &attempts), 0);
        assert_eq!(count(&path, reserved), held);
        let txs: Vec<(String, u64)> = funding
            .iter()
            .map(|(_, raw)| (raw.clone(), 39999))
            .collect();
        discover_tip(g, &account, &ours, &txs, false, 40_001).unwrap();
        let ready = admit_against(g, &op, &funding, 3000, 40_001, &|_| 40_001).unwrap();
        assert_eq!(ready["status"], "ready", "{ready}");
        assert_eq!(ready["txid"], signed["txid"], "the same exact bytes");
        let tx = zcash_primitives::transaction::Transaction::read(
            &hex::decode(ready["bytes"].as_str().unwrap()).unwrap()[..],
            zcash_protocol::consensus::BranchId::Nu8,
        )
        .unwrap();
        assert_eq!(tx.txid().to_string(), signed["txid"].as_str().unwrap());
        assert_eq!(count(&path, &attempts), 1, "{route}: one admitted attempt");
        assert_eq!(step(g).1, signed["txid"]);
        crate::wallet::storage_close(g).unwrap();
        std::fs::remove_file(&path).ok();
    }
}
