// Mainnet NU8 at 3,685,000 (#482). Two exact built-in predecessors exist on mainnet: the
// zcash-js-network/2 preset (no NU8 field, before 2.0.0) and the 2.0.0 zcash-js-network/3
// preset with `"Nu8":null`. Each rebinds directly, in the open transaction, to the scheduled
// /3 preset of the mainnet genesis; nothing chains through an intermediate document. The
// fixtures are synthetic wallets on disposable files: notes in shifted compact blocks, never
// a live chain.
use super::nu7_to_nu8_preset_rebind::{
    Funded, Stored, abandon, checkpoint, finalize_and_submit, finalized_submission_on, funded_at,
    genesis, payment, retained_rows, stored_birthday_parameters, sync_tip, viewing_key,
};
use serde_json::{Value, json};

const MAIN_GENESIS: &str = "00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08";
const MAIN_V2: &str = r#"{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405}"#;
/// The 2.0.0 mainnet preset: version 3 with NU8 inactive.
const MAIN_V3_UNSCHEDULED: &str = r#"{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405,"Nu8":null}"#;
/// The scheduled mainnet preset (src/network-presets.ts).
const MAIN_V3: &str = r#"{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405,"Nu8":3685000}"#;
const TEST_GENESIS: &str = "05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38";
const H: u32 = 3_685_000;
const NU7_BRANCH_ID: u32 = 0x7719_0ad9;
const NU8_BRANCH_ID: u32 = 0x42e1_3092;

const PREDECESSORS: [Stored<'static>; 2] = [
    Stored {
        bytes: MAIN_V2,
        format: "zcash-js-network/2",
        genesis: MAIN_GENESIS,
        network: "main",
    },
    Stored {
        bytes: MAIN_V3_UNSCHEDULED,
        format: "zcash-js-network/3",
        genesis: MAIN_GENESIS,
        network: "main",
    },
];

fn open(path: &str, format: &str, bytes: &str) -> Result<u32, String> {
    crate::wallet::initialize_path(path, format, bytes.as_bytes(), &genesis(MAIN_GENESIS))
}

fn open_v3(path: &str) -> Result<u32, String> {
    open(path, "zcash-js-network/3", MAIN_V3)
}

/// The stored marker row and every account's metadata: what a refused open must not change.
fn persisted(path: &str) -> (Vec<u8>, Vec<String>) {
    let conn = rusqlite::Connection::open(path).unwrap();
    let marker = conn
        .query_row("SELECT parameters FROM ext_wallet_storage", [], |r| {
            r.get(0)
        })
        .unwrap();
    let mut statement = conn
        .prepare("SELECT metadata FROM ext_viewing_accounts ORDER BY rowid")
        .unwrap();
    let accounts = statement
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    (marker, accounts)
}

fn refused_unchanged(path: &str, format: &str, bytes: &str) {
    let before = persisted(path);
    assert_eq!(
        open(path, format, bytes).unwrap_err(),
        "NETWORK_MISMATCH",
        "{format} {bytes}"
    );
    assert_eq!(persisted(path), before, "refused without mutation");
}

fn new_wallet(stored: &Stored) -> String {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/nu8-mainnet-{}.db", uuid::Uuid::new_v4());
    let g = open(&path, stored.format, stored.bytes).unwrap();
    super::call(
        g,
        "account_import",
        json!({"viewingKey":viewing_key(stored.bytes, 10),
            "birthday":checkpoint(stored.bytes, MAIN_GENESIS, "main", 3_600_000)}),
    )
    .unwrap();
    crate::wallet::storage_close(g).unwrap();
    path
}

// Both exact predecessors rebind directly to the scheduled preset, with their birthdays, and
// stay rebound across reopen. Other genesis hashes, other schedules (including a different
// NU8 height and the testnet preset), the obsolete 2.0.0 successor and downgrades are refused
// without mutation.
#[test]
fn mainnet_predecessors_rebind_directly_to_scheduled_preset() {
    for stored in &PREDECESSORS {
        let path = new_wallet(stored);
        let other = |bytes: &str, display_genesis: &str| {
            crate::wallet::initialize_path(
                &path,
                "zcash-js-network/3",
                bytes.as_bytes(),
                &genesis(display_genesis),
            )
        };
        let before = persisted(&path);
        assert_eq!(
            other(MAIN_V3, TEST_GENESIS).unwrap_err(),
            "NETWORK_MISMATCH"
        );
        assert_eq!(persisted(&path), before);
        for unrelated in [
            MAIN_V3.replace("3685000", "3685001"),
            MAIN_V3.replace("3685000", "3684999"),
            MAIN_V3.replace("3543405", "3543406"),
        ] {
            refused_unchanged(&path, "zcash-js-network/3", &unrelated);
        }
        if stored.bytes == MAIN_V2 {
            // 2.0.0 rebound /2 to the unscheduled /3; that document is no longer a successor.
            refused_unchanged(&path, "zcash-js-network/3", MAIN_V3_UNSCHEDULED);
        }
        for _ in 0..2 {
            let g = open_v3(&path).unwrap();
            assert_eq!(
                crate::wallet::storage_binding(g).unwrap(),
                MAIN_V3.as_bytes()
            );
            crate::wallet::storage_close(g).unwrap();
        }
        assert_eq!(stored_birthday_parameters(&path), [MAIN_V3]);
        // One-way: neither predecessor reopens the rebound wallet.
        for old in &PREDECESSORS {
            refused_unchanged(&path, old.format, old.bytes);
        }
    }
}

// The rebind keeps balances, history and accounts, and the next transaction targets NU8: at
// tip H-1 a predecessor proposes NU7 for height H, the scheduled preset NU8. The unused
// predecessor proposal blocks the rebind until abandoned (the refused open rolls back and
// can simply be retried), and accounts still import afterwards.
#[test]
fn mainnet_rebind_keeps_funds_history_and_targets_nu8_next() {
    for stored in &PREDECESSORS {
        let (w, g) = funded_at(stored, u64::from(H - 1));
        let snapshot = |g: u32| {
            let mut balance =
                super::call(g, "account_balance", json!({"accountId":w.account,
                    "confirmations":{"trusted":1,"untrusted":1,"allowZeroConfirmationShielding":true}}))
                .unwrap();
            balance.as_object_mut().unwrap().remove("scan");
            let mut history: Value = serde_json::from_str(
                &crate::wallet::query::query_call(
                    g,
                    "wallet_history",
                    &json!({"accountId":w.account}).to_string(),
                )
                .unwrap(),
            )
            .unwrap();
            history.as_object_mut().unwrap().remove("scan");
            (balance, history)
        };
        let before = snapshot(g);
        assert!(
            !before.1["items"].as_array().unwrap().is_empty(),
            "{before:?}"
        );
        let old = w.propose(g, "sapling");
        assert_eq!(old["targetHeight"], H);
        assert_eq!(old["branchId"], NU7_BRANCH_ID);
        crate::wallet::storage_close(g).unwrap();
        crate::wallet::signer::signer_release(w.token).unwrap();
        refused_unchanged(&w.path, "zcash-js-network/3", MAIN_V3);
        let g = open(&w.path, stored.format, stored.bytes).unwrap();
        assert_eq!(
            abandon(g, &old, None).unwrap()["state"]["phase"],
            "abandoned"
        );
        crate::wallet::storage_close(g).unwrap();

        let g = open_v3(&w.path).unwrap();
        assert_eq!(snapshot(g), before);
        assert_eq!(payment(g, &old).unwrap()["state"]["phase"], "abandoned");
        let next = w.propose(g, "sapling");
        assert_eq!(next["targetHeight"], H);
        assert_eq!(next["branchId"], NU8_BRANCH_ID);
        super::call(
            g,
            "account_import",
            json!({"viewingKey":viewing_key(MAIN_V3, 12),"birthday":checkpoint(MAIN_V3, MAIN_GENESIS, "main", 3_600_000)}),
        )
        .unwrap();
        assert_eq!(
            super::call(g, "account_list", json!({}))
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            2
        );
        crate::wallet::storage_close(g).unwrap();
        assert_eq!(stored_birthday_parameters(&w.path), [MAIN_V3, MAIN_V3]);
        let g = open_v3(&w.path).unwrap();
        assert_eq!(payment(g, &next).unwrap()["state"]["phase"], "proposed");
        crate::wallet::storage_close(g).unwrap();
    }
}

// Blocks at or above H stored under a predecessor were scanned under NU7 rules: the rebind is
// refused without mutation and the wallet stays usable under its predecessor.
#[test]
fn mainnet_rebind_refuses_old_rule_blocks_at_or_above_activation() {
    for stored in &PREDECESSORS {
        for tip in [H, H + 1] {
            let (w, g) = funded_at(stored, u64::from(tip));
            crate::wallet::storage_close(g).unwrap();
            crate::wallet::signer::signer_release(w.token).unwrap();
            refused_unchanged(&w.path, "zcash-js-network/3", MAIN_V3);
            let g = open(&w.path, stored.format, stored.bytes).unwrap();
            assert_eq!(
                crate::wallet::storage_binding(g).unwrap(),
                stored.bytes.as_bytes()
            );
            crate::wallet::storage_close(g).unwrap();
        }
    }
}

fn to_v1(path: &str) {
    super::operations::to_v1(&rusqlite::Connection::open(path).unwrap());
}

// An unsigned PCZT built under a predecessor for height H can never mine on the NU8 branch.
// The rebind refuses it; under the predecessor it is abandonable offline only with the
// caller's confirmation that it was never signed elsewhere (2.0.0 could not, since its
// unscheduled preset had no successor), keeping the PCZT as evidence. Then the upgrade
// proceeds. Both operation schemas.
#[test]
fn mainnet_crossing_unsigned_pczt_is_abandoned_offline_then_rebinds() {
    for stored in &PREDECESSORS {
        for v1 in [false, true] {
            let (w, g) = funded_at(stored, u64::from(H - 1));
            let built = w.propose(g, "ironwood");
            assert_eq!(built["targetHeight"], H);
            w.build(g, &built);
            crate::wallet::storage_close(g).unwrap();
            crate::wallet::signer::signer_release(w.token).unwrap();
            if v1 {
                to_v1(&w.path);
            }
            refused_unchanged(&w.path, "zcash-js-network/3", MAIN_V3);
            let g = open(&w.path, stored.format, stored.bytes).unwrap();
            for confirm in [None, Some(false)] {
                assert_eq!(
                    abandon(g, &built, confirm).unwrap_err(),
                    "CONFIRMATION_REQUIRED"
                );
            }
            let rows = retained_rows(&w.path, &built["operationId"]);
            assert_eq!(rows, [1, 0, 0]);
            assert_eq!(
                abandon(g, &built, Some(true)).unwrap()["state"]["phase"],
                "abandoned"
            );
            crate::wallet::storage_close(g).unwrap();
            let g = open_v3(&w.path).unwrap();
            assert_eq!(payment(g, &built).unwrap()["state"]["phase"], "abandoned");
            crate::wallet::storage_close(g).unwrap();
            assert_eq!(retained_rows(&w.path, &built["operationId"]), rows);
        }
    }
}

// Unfinished work built for a height below H keeps its branch under the successor: the
// dormant wallet rebinds with it unresolved, never rebuilds it, and it cannot be abandoned
// on a confirmation (a copy may have been signed elsewhere) until the scheduled preset's
// chain passes its expiry by the rewind window.
#[test]
fn mainnet_dormant_unsigned_pczt_below_activation_carries_through() {
    for stored in &PREDECESSORS {
        for v1 in [false, true] {
            let (w, g) = funded_at(stored, u64::from(H - 30_000));
            let built = w.propose(g, "ironwood");
            w.build(g, &built);
            let expiry = payment(g, &built).unwrap()["state"]["steps"][0]["expiry"]["height"]
                .as_u64()
                .unwrap() as u32;
            assert!(expiry != 0 && expiry < H);
            let rows = retained_rows(&w.path, &built["operationId"]);
            crate::wallet::storage_close(g).unwrap();
            crate::wallet::signer::signer_release(w.token).unwrap();
            if v1 {
                to_v1(&w.path);
            }
            let g = open_v3(&w.path).unwrap();
            assert_ne!(payment(g, &built).unwrap()["state"]["phase"], "abandoned");
            let rebuild = crate::wallet::pczt_build::pczt_build_call(
                g,
                "pczt_build",
                &json!({"operationId":built["operationId"],"proposalId":built["proposalId"],
                    "reviewCommitment":built["reviewCommitment"]})
                .to_string(),
            );
            assert!(rebuild.is_err(), "{rebuild:?}");
            assert_eq!(
                abandon(g, &built, Some(true)).unwrap_err(),
                "ROLE_PRECONDITION"
            );
            crate::wallet::storage_close(g).unwrap();
            sync_tip(&w.path, H - 30_000, expiry + 999);
            let g = open_v3(&w.path).unwrap();
            assert_eq!(
                abandon(g, &built, Some(true)).unwrap_err(),
                "ROLE_PRECONDITION"
            );
            crate::wallet::storage_close(g).unwrap();
            sync_tip(&w.path, H - 30_000, (H + 2_000).max(expiry + 1000));
            let g = open_v3(&w.path).unwrap();
            assert_eq!(
                abandon(g, &built, None).unwrap()["state"]["phase"],
                "abandoned"
            );
            crate::wallet::storage_close(g).unwrap();
            assert_eq!(retained_rows(&w.path, &built["operationId"]), rows);
        }
    }
}

fn signed_bytes(g: u32, id: &str) -> Vec<Value> {
    serde_json::from_str::<Value>(&crate::wallet::pczt_finalize::finalized_get(g, id).unwrap())
        .unwrap()["transactions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| json!([t["txid"], t["bytes"], t["exactBytesSha256"]]))
        .collect()
}

/// Every reserved input across the note pools: proposal locks (owner, expiry) and spends
/// recorded for the retained, unmined transaction.
fn reservations(path: &str) -> Vec<String> {
    let conn = rusqlite::Connection::open(path).unwrap();
    let mut all = vec![];
    for pool in ["sapling", "orchard", "ironwood"] {
        for sql in [
            format!(
                "SELECT '{pool} lock '||id||' '||hex(lock_owner)||' '||lock_expiry_height FROM {pool}_received_notes WHERE lock_owner IS NOT NULL ORDER BY id"
            ),
            format!(
                "SELECT '{pool} spend '||{pool}_received_note_id||' '||transaction_id FROM {pool}_received_note_spends ORDER BY 1"
            ),
        ] {
            let mut statement = conn.prepare(&sql).unwrap();
            let rows = statement.query_map([], |r| r.get::<_, String>(0)).unwrap();
            all.extend(rows.map(Result::unwrap));
        }
    }
    all
}

fn tip_hash(path: &str, tip: u32) -> String {
    let conn = rusqlite::Connection::open(path).unwrap();
    let mut h: Vec<u8> = conn
        .query_row("SELECT hash FROM blocks WHERE height=?1", [tip], |r| {
            r.get(0)
        })
        .unwrap();
    h.reverse();
    hex::encode(h)
}

/// The operation's journal rows that bind its identity, review and consent: the proposal
/// (account, plan, policy, revision), its idempotency intent, and, in `all` mode, every
/// retained attempt and submission row (v1 tables are reshaped by the operation upgrade).
fn journal(path: &str, operation: &Value, all: bool) -> Vec<String> {
    let conn = rusqlite::Connection::open(path).unwrap();
    let raw = hex::decode(operation.as_str().unwrap()).unwrap();
    let mut queries = vec![
        "SELECT operation,account,plan,policy,revision FROM ext_wallet_proposals WHERE operation=?1",
        "SELECT * FROM ext_wallet_proposal_intents WHERE operation=?1",
    ];
    if all {
        queries.push("SELECT * FROM ext_wallet_attempts WHERE operation=?1");
        queries.push("SELECT * FROM ext_wallet_finalized WHERE operation=?1");
    }
    let mut rows = vec![];
    for sql in queries {
        let Ok(mut statement) = conn.prepare(sql) else {
            continue; // Optional in v1 storage.
        };
        let width = statement.column_count();
        let found = statement
            .query_map([&raw], |r| {
                (0..width)
                    .map(|i| {
                        r.get::<_, rusqlite::types::Value>(i)
                            .map(|v| format!("{v:?}"))
                    })
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
            .unwrap();
        rows.extend(found.map(|row| row.unwrap().join("|")));
    }
    rows
}

// A fully signed, expiring payment submitted under a predecessor carries through the rebind
// unresolved with its exact bytes, attempt, journal rows and reservations, in both operation
// schemas. At tip H-1 it carries the NU7 branch for height H: it is never dispatched again
// under the scheduled preset, cannot be abandoned inside its settlement window, and retires
// once the successor's chain lapses it. At tip H-500 its branch is the same under both
// documents and the same exact bytes may still be dispatched.
fn signed_payment_carries(stored: &Stored, v1: bool, tip: u32) {
    let (w, g, plan, finalized) = finalized_submission_on(stored, tip);
    let id = plan["operationId"].as_str().unwrap().to_string();
    assert_eq!(plan["targetHeight"], tip + 1);
    assert_eq!(plan["branchId"], NU7_BRANCH_ID);
    let expiry = payment(g, &plan).unwrap()["state"]["steps"][0]["expiry"]["height"]
        .as_u64()
        .unwrap() as u32;
    assert!(expiry != 0 && expiry + 1000 >= H);
    let signed = signed_bytes(g, &id);
    let rows = retained_rows(&w.path, &plan["operationId"]);
    assert_eq!(rows[1..], [1, 1]);
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
    if v1 {
        to_v1(&w.path);
    }
    let reserved = reservations(&w.path);
    assert!(!reserved.is_empty());
    let bound = journal(&w.path, &plan["operationId"], !v1);
    assert!(!bound.is_empty());
    let g = open_v3(&w.path).unwrap();
    assert_eq!(reservations(&w.path), reserved, "reservations kept");
    assert_eq!(
        journal(&w.path, &plan["operationId"], !v1),
        bound,
        "id, review and consent kept"
    );
    let call = |command: &str, input: Value| {
        crate::wallet::payment::payment_call(g, command, &input.to_string())
            .map(|s| serde_json::from_str::<Value>(&s).unwrap())
    };
    call(
        "payment_reconcile",
        json!({"operationId":id,"wallTimeMs":9_000_000}),
    )
    .unwrap();
    let state = payment(g, &plan).unwrap();
    assert_eq!(state["state"]["phase"], "observing", "{state}");
    let attempts = state["state"]["steps"][0]["attempts"].as_array().unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0]["outcome"], "unknown");
    assert_eq!(signed_bytes(g, &id), signed);
    let observed = call("payment_observe", json!({"operationId":id,"stepIndex":0,"wallTimeMs":9_000_001,
        "observation":{"sourceId":"fixture","observedAt":"2026-12-17T03:00:00.000Z","txid":finalized["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":tip,"hash":tip_hash(&w.path, tip)},"priorInclusion":null}}))
    .unwrap();
    let begin = call(
        "payment_attempt_begin",
        json!({"operationId":id,"stepIndex":0,"sourceId":"fixture",
        "routeBinding":"01".repeat(32),"mode":"explicit","origin":"broadcast","wallTimeMs":9_000_002,
        "monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],"maximum":2097152}),
    );
    if tip + 1 >= H {
        // NU7 bytes are never dispatched for a height the scheduled preset makes NU8.
        assert_eq!(begin.unwrap_err(), "PAYMENT_BLOCKED");
    } else {
        // The same exact signed bytes, under the review and consent given before the rebind.
        let begun = begin.unwrap();
        assert_eq!(
            hex::encode(hex::decode(begun["bytes"].as_str().unwrap()).unwrap()),
            signed[0][1].as_str().unwrap(),
            "{begun}"
        );
    }
    assert_eq!(
        abandon(g, &plan, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    assert_eq!(signed_bytes(g, &id), signed, "never re-signed");
    crate::wallet::storage_close(g).unwrap();
    sync_tip(&w.path, tip, expiry + 1000);
    let g = open_v3(&w.path).unwrap();
    crate::wallet::payment::payment_call(
        g,
        "payment_reconcile",
        &json!({"operationId":id,"wallTimeMs":9_000_003}).to_string(),
    )
    .unwrap();
    assert_eq!(
        abandon(g, &plan, None).unwrap()["state"]["phase"],
        "abandoned"
    );
    assert_eq!(signed_bytes(g, &id), signed);
    crate::wallet::storage_close(g).unwrap();
}

#[test]
fn mainnet_signed_crossing_payment_carries_through_without_redispatch() {
    for stored in &PREDECESSORS {
        for v1 in [false, true] {
            signed_payment_carries(stored, v1, H - 1);
        }
    }
}

#[test]
fn mainnet_signed_pre_activation_payment_carries_through_and_stays_dispatchable() {
    for stored in &PREDECESSORS {
        for v1 in [false, true] {
            signed_payment_carries(stored, v1, H - 500);
        }
    }
}

// Signed bytes with expiry height 0 never lapse, so the successor could never settle them:
// the rebind refuses them without mutation.
#[test]
fn mainnet_rebind_refuses_zero_expiry_signed_bytes() {
    for stored in &PREDECESSORS {
        let (w, g, plan, _) = finalized_submission_on(stored, H - 1);
        crate::wallet::storage_close(g).unwrap();
        crate::wallet::signer::signer_release(w.token).unwrap();
        let raw = hex::decode(plan["operationId"].as_str().unwrap()).unwrap();
        let conn = rusqlite::Connection::open(&w.path).unwrap();
        let mut bytes: Vec<u8> = conn
            .query_row(
                "SELECT bytes FROM ext_wallet_finalized WHERE operation=?1",
                [&raw],
                |r| r.get(0),
            )
            .unwrap();
        bytes[16..20].fill(0);
        conn.execute(
            "UPDATE ext_wallet_finalized SET bytes=?2 WHERE operation=?1",
            rusqlite::params![raw, bytes],
        )
        .unwrap();
        drop(conn);
        refused_unchanged(&w.path, "zcash-js-network/3", MAIN_V3);
    }
}

fn keyed(w: &Funded, g: u32, key: &str, to: &Value) -> Result<Value, String> {
    let state: Value =
        serde_json::from_str(&crate::wallet::sync::sync_call(g, "scan_state", "{}").unwrap())
            .unwrap();
    let input = json!({
        "accountId": w.account, "revision": state["revision"], "idempotencyKey": key,
        "payments": [{"to": to, "amount": "10000"}],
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

/// What 2.0.0 did on its own /2 -> unscheduled /3 rebind: rewrite the marker and every
/// birthday. Replayed here on the file, since that successor is no longer built in.
fn rebind_as_2_0_0(path: &str) {
    let conn = rusqlite::Connection::open(path).unwrap();
    conn.execute(
        "UPDATE ext_wallet_storage SET parameters=?1",
        [MAIN_V3_UNSCHEDULED.as_bytes()],
    )
    .unwrap();
    conn.execute(
        "UPDATE ext_viewing_accounts SET metadata=json_set(metadata,'$.birthday.parameters',?1)",
        [hex::encode(MAIN_V3_UNSCHEDULED)],
    )
    .unwrap();
}

// Keyed retries across successive upgrades /2 -> unscheduled /3 (2.0.0) -> scheduled /3: an
// identical retry names the operation committed under either predecessor, with its id,
// review and state, instead of IDEMPOTENCY_CONFLICT or a new operation. A changed intent
// still conflicts.
#[test]
fn mainnet_keyed_retries_find_operations_from_both_predecessors() {
    let (w, g) = funded_at(&PREDECESSORS[0], u64::from(H - 1));
    let to = super::call(
        g,
        "address_next",
        json!({"accountId":w.account,"request":{"format":"transparent"}}),
    )
    .unwrap()["address"]
        .clone();
    // Under /2: committed, then abandoned (2.0.0 rebinds only once nothing is unresolved).
    let first = keyed(&w, g, "upgrade-1", &to).unwrap();
    abandon(g, &first, None).unwrap();
    let first_retry = keyed(&w, g, "upgrade-1", &to);
    crate::wallet::storage_close(g).unwrap();
    rebind_as_2_0_0(&w.path);
    // Under the unscheduled /3: committed and left pending.
    let g = open(&w.path, "zcash-js-network/3", MAIN_V3_UNSCHEDULED).unwrap();
    assert_eq!(keyed(&w, g, "upgrade-1", &to), first_retry);
    let second = keyed(&w, g, "upgrade-2", &to).unwrap();
    assert_eq!(second["branchId"], NU7_BRANCH_ID);
    abandon(g, &second, None).unwrap();
    let second_retry = keyed(&w, g, "upgrade-2", &to);
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();

    let g = open_v3(&w.path).unwrap();
    assert_eq!(keyed(&w, g, "upgrade-1", &to), first_retry, "/2 operation");
    assert_eq!(
        keyed(&w, g, "upgrade-2", &to),
        second_retry,
        "unscheduled /3 operation"
    );
    for key in ["upgrade-1", "upgrade-2"] {
        let other = super::call(
            g,
            "address_next",
            json!({"accountId":w.account,"request":{"format":"transparent"}}),
        )
        .unwrap()["address"]
            .clone();
        assert_eq!(
            keyed(&w, g, key, &other).unwrap_err(),
            "IDEMPOTENCY_CONFLICT"
        );
    }
    let count: i64 = rusqlite::Connection::open(&w.path)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM ext_wallet_proposals", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(count, 2, "no replacement operation");
    // A fresh key under the scheduled preset proposes NU8, bound to the current schedule.
    let fresh = keyed(&w, g, "upgrade-3", &to).unwrap();
    assert_eq!(fresh["branchId"], NU8_BRANCH_ID);
    assert!(fresh.get("reviewedUnder").is_none(), "{fresh}");
    crate::wallet::storage_close(g).unwrap();
}

/// A keyed replay of an operation reviewed before the rebind names the exact predecessor it was
/// reviewed under (the host validates its branch against that schedule); otherwise it is the
/// original review unchanged.
fn rebound_review(mut replay: Value, stored: &Stored) -> Value {
    let reviewed = replay
        .as_object_mut()
        .unwrap()
        .remove("reviewedUnder")
        .expect("reviewedUnder");
    assert_eq!(
        reviewed,
        json!({"parametersFormat": stored.format, "parameters": stored.bytes})
    );
    replay
}

fn proving() -> (Vec<u8>, Vec<u8>) {
    let root = std::env::var("PCZT_PROVING_PARAMETERS").unwrap();
    (
        std::fs::read(format!("{root}/sapling-spend.params")).unwrap(),
        std::fs::read(format!("{root}/sapling-output.params")).unwrap(),
    )
}

/// Every native entry that could hand retained pre-upgrade work to a signer or extend it,
/// for each review the caller may hold: restoring the proposal (where signing, proving and
/// PCZT export start), building, importing or finalizing a PCZT, and the fused native send.
fn extension_attempts(
    g: u32,
    token: u32,
    id: &str,
    reviews: &[&Value],
    artifact: &Value,
) -> Vec<(&'static str, Result<String, String>)> {
    let (spend, output) = proving();
    let mut out = vec![(
        "proposal_get",
        crate::wallet::proposal::proposal_call(
            g,
            "proposal_get",
            &json!({"operationId":id}).to_string(),
        ),
    )];
    for review in reviews {
        out.push((
            "pczt_build",
            crate::wallet::pczt_build::pczt_build_call(
                g,
                "pczt_build",
                &json!({"operationId":id,"proposalId":review["proposalId"],
                    "reviewCommitment":review["reviewCommitment"]})
                .to_string(),
            ),
        ));
        out.push((
            "fused_send",
            crate::wallet::fused_send::fused_send_call(
                g,
                id,
                review["proposalId"].as_str().unwrap(),
                review["reviewCommitment"].as_str().unwrap(),
                token,
                &spend,
                &output,
                4194304,
            ),
        ));
    }
    let bytes = hex::decode(artifact["bytes"].as_str().unwrap()).unwrap();
    out.push((
        "pczt_import",
        crate::wallet::pczt_build::pczt_import_call(g, id, &bytes, 4194304),
    ));
    out.push((
        "pczt_finalize",
        crate::wallet::pczt_finalize::pczt_finalize_call(
            g,
            id,
            artifact["artifactId"].as_str().unwrap(),
            &spend,
            &output,
            4194304,
        ),
    ));
    out
}

fn artifacts(path: &str) -> i64 {
    rusqlite::Connection::open(path)
        .unwrap()
        .query_row("SELECT count(*) FROM ext_wallet_pczt_artifacts", [], |r| {
            r.get(0)
        })
        .unwrap()
}

// #482 HOLD 1: an unsigned PCZT built under a predecessor for H-1 is admitted by the rebind
// (its branch is NU7 under both documents), but work reviewed under the old document is never
// extended under the new one. After the upgrade, at the old tip, at H-1 and at H, a keyed
// retry returns the original review, and every path that could reach a signer, add an
// artifact, finalize bytes or dispatch refuses before doing so; the PCZT later lapses.
// Both predecessors, both operation schemas.
#[test]
fn mainnet_retained_pre_activation_pczt_is_never_signed_after_rebind() {
    for stored in &PREDECESSORS {
        for v1 in [false, true] {
            let start = H - 2;
            let (w, g) = funded_at(stored, u64::from(start));
            let to = super::call(
                g,
                "address_next",
                json!({"accountId":w.account,"request":{"format":"transparent"}}),
            )
            .unwrap()["address"]
                .clone();
            let plan = keyed(&w, g, "held", &to).unwrap();
            assert_eq!(plan["targetHeight"], H - 1);
            assert_eq!(plan["branchId"], NU7_BRANCH_ID);
            w.build(g, &plan);
            let id = plan["operationId"].as_str().unwrap().to_string();
            let artifact: Value = serde_json::from_str(
                &crate::wallet::pczt_build::pczt_build_call(
                    g,
                    "pczt_get_artifact",
                    &json!({"operationId":id}).to_string(),
                )
                .unwrap(),
            )
            .unwrap();
            let expiry = payment(g, &plan).unwrap()["state"]["steps"][0]["expiry"]["height"]
                .as_u64()
                .unwrap() as u32;
            let rows = retained_rows(&w.path, &plan["operationId"]);
            assert_eq!(rows, [1, 0, 0]);
            crate::wallet::storage_close(g).unwrap();
            if v1 {
                to_v1(&w.path);
            }
            let mut at = start;
            for tip in [start, H - 1, H] {
                if tip != at {
                    sync_tip(&w.path, at, tip);
                    at = tip;
                }
                let g = open_v3(&w.path).unwrap();
                let replay = keyed(&w, g, "held", &to).unwrap();
                let outcomes = extension_attempts(g, w.token, &id, &[&plan, &replay], &artifact);
                for (entry, outcome) in &outcomes {
                    assert!(
                        outcome.is_err(),
                        "tip {tip}: {entry} extended pre-upgrade work: {outcome:?}"
                    );
                }
                assert_eq!(outcomes[0].1.as_ref().unwrap_err(), "STALE_PROPOSAL");
                assert_eq!(
                    rebound_review(replay, stored),
                    plan,
                    "tip {tip}: keyed retry keeps the original review"
                );
                assert_ne!(payment(g, &plan).unwrap()["state"]["phase"], "abandoned");
                crate::wallet::storage_close(g).unwrap();
                assert_eq!(
                    retained_rows(&w.path, &plan["operationId"]),
                    rows,
                    "tip {tip}"
                );
                assert_eq!(artifacts(&w.path), 0, "tip {tip}: no new artifact");
            }
            sync_tip(&w.path, at, expiry + 1000);
            let g = open_v3(&w.path).unwrap();
            assert_eq!(
                abandon(g, &plan, None).unwrap()["state"]["phase"],
                "abandoned"
            );
            crate::wallet::storage_close(g).unwrap();
            assert_eq!(retained_rows(&w.path, &plan["operationId"]), rows);
            crate::wallet::signer::signer_release(w.token).unwrap();
        }
    }
}

fn consent(path: &str) -> Vec<String> {
    let conn = rusqlite::Connection::open(path).unwrap();
    let mut statement = conn
        .prepare("SELECT hex(operation)||'|'||step||'|'||COALESCE(consent,'') FROM ext_wallet_submission ORDER BY 1")
        .unwrap();
    statement
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

// #482 HOLD 2: a keyed, signed payment that was dispatched under a predecessor keeps its
// review across the rebind and later reopens: the same operation id, proposal, review
// commitment and reviewed branch (NU7 even for a target the new preset makes NU8), the same
// exact bytes and the same consent evidence. A changed intent still conflicts. Recovery under
// that consent may resubmit the same bytes while the next block is NU7, and never once the
// next block is NU8.
fn keyed_signed_payment_keeps_review_and_consent(stored: &Stored, v1: bool, tip: u32) {
    let (w, g) = funded_at(stored, u64::from(tip));
    let to = super::call(
        g,
        "address_next",
        json!({"accountId":w.account,"request":{"format":"transparent"}}),
    )
    .unwrap()["address"]
        .clone();
    let plan = keyed(&w, g, "signed", &to).unwrap();
    assert_eq!(plan["branchId"], NU7_BRANCH_ID);
    let id = plan["operationId"].as_str().unwrap().to_string();
    let (finalized, begun) = finalize_and_submit(&w, g, stored, &plan, tip);
    let call = |g: u32, command: &str, input: Value| {
        crate::wallet::payment::payment_call(g, command, &input.to_string())
            .map(|s| serde_json::from_str::<Value>(&s).unwrap())
    };
    // The broadcaster accepted it: evidence of a dispatch, which automatic recovery follows.
    call(
        g,
        "payment_attempt_finish",
        json!({"operationId":id,"attemptId":begun["attemptId"],"outcome":"acknowledged",
            "txid":finalized["txid"],"wallTimeMs":1001}),
    )
    .unwrap();
    let signed = signed_bytes(g, &id);
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
    if v1 {
        to_v1(&w.path);
    }
    let evidence = consent(&w.path);
    assert_eq!(evidence.len(), 1);
    assert!(evidence[0].contains("\"binding\""), "{evidence:?}");
    for reopen in 0..2 {
        let g = open_v3(&w.path).unwrap();
        assert_eq!(
            rebound_review(keyed(&w, g, "signed", &to).unwrap(), stored),
            plan,
            "reopen {reopen}: id, proposal, commitment and branch kept"
        );
        let other = super::call(
            g,
            "address_next",
            json!({"accountId":w.account,"request":{"format":"transparent"}}),
        )
        .unwrap()["address"]
            .clone();
        assert_eq!(
            keyed(&w, g, "signed", &other).unwrap_err(),
            "IDEMPOTENCY_CONFLICT"
        );
        assert_eq!(signed_bytes(g, &id), signed);
        crate::wallet::storage_close(g).unwrap();
        assert_eq!(consent(&w.path), evidence, "reopen {reopen}: consent kept");
    }
    let g = open_v3(&w.path).unwrap();
    // The host derives the consent's route under the document the payment was reviewed
    // under; a payment proposed after the upgrade names none.
    assert_eq!(
        payment(g, &plan).unwrap()["reviewedUnder"],
        json!({"parametersFormat":stored.format,"parameters":stored.bytes})
    );
    let fresh = w.propose(g, "ironwood");
    assert_eq!(payment(g, &fresh).unwrap()["reviewedUnder"], Value::Null);
    abandon(g, &fresh, None).unwrap();
    let observed = call(g, "payment_observe", json!({"operationId":id,"stepIndex":0,"wallTimeMs":9_000_000,
        "observation":{"sourceId":"fixture","observedAt":"2026-12-17T03:00:00.000Z","txid":finalized["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":tip,"hash":tip_hash(&w.path, tip)},"priorInclusion":null}}))
    .unwrap();
    let automatic = call(
        g,
        "payment_attempt_begin",
        json!({"operationId":id,"stepIndex":0,"sourceId":"fixture",
        "routeBinding":"01".repeat(32),"mode":"automatic","wallTimeMs":9_000_001,
        "monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],
        "policy":{"maxAttempts":3,"minIntervalMs":100},"maximum":2097152}),
    );
    let attempts = |g| {
        payment(g, &plan).unwrap()["state"]["steps"][0]["attempts"]
            .as_array()
            .unwrap()
            .len()
    };
    if tip + 1 >= H {
        // The next block is NU8: the retained NU7 bytes are never dispatched, by either mode.
        assert!(
            matches!(&automatic, Err(e) if e == "PAYMENT_BLOCKED")
                || matches!(&automatic, Ok(v) if v.is_null()),
            "{automatic:?}"
        );
        let explicit = call(
            g,
            "payment_attempt_begin",
            json!({"operationId":id,"stepIndex":0,"sourceId":"fixture",
            "routeBinding":"01".repeat(32),"mode":"explicit","origin":"broadcast","wallTimeMs":9_000_002,
            "monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],"maximum":2097152}),
        );
        assert_eq!(explicit.unwrap_err(), "PAYMENT_BLOCKED");
        assert_eq!(attempts(g), 1);
    } else {
        // The consent given before the upgrade still authorizes recovery of the same bytes.
        let begun = automatic.unwrap();
        assert_eq!(begun["bytes"], json!(signed[0][1]), "{begun}");
        assert_eq!(attempts(g), 2);
    }
    assert_eq!(signed_bytes(g, &id), signed, "never re-signed");
    crate::wallet::storage_close(g).unwrap();
}

#[test]
fn mainnet_keyed_signed_payment_keeps_review_and_consent_and_recovers_before_activation() {
    for stored in &PREDECESSORS {
        for v1 in [false, true] {
            keyed_signed_payment_keeps_review_and_consent(stored, v1, H - 500);
        }
    }
}

#[test]
fn mainnet_keyed_signed_crossing_payment_keeps_nu7_review_and_stays_blocked() {
    for stored in &PREDECESSORS {
        for v1 in [false, true] {
            keyed_signed_payment_keeps_review_and_consent(stored, v1, H - 1);
        }
    }
}

// Writes dormant mainnet wallets for the JS endpoint test
// (tests/wallet/dormant-upgrade-sync.test.js) under DORMANT_FIXTURE_DIR, alongside the
// testnet ones `generate_dormant_upgrade_fixtures` writes: one directory per case holding
// `wallet.db`, and `<case>.json` describing it. Each was closed at 3,655,000 under one of the
// two mainnet predecessors with a payment settling before activation.
#[test]
#[ignore = "writes fixtures for tests/wallet/dormant-upgrade-sync.test.js"]
fn generate_mainnet_dormant_upgrade_fixtures() {
    let out = std::path::PathBuf::from(std::env::var("DORMANT_FIXTURE_DIR").unwrap());
    let tip = H - 30_000;
    for (name, stored, finalized, v1) in [
        (
            "mainnet-unscheduled-finalized",
            &PREDECESSORS[1],
            true,
            false,
        ),
        (
            "mainnet-unscheduled-unsigned-v1",
            &PREDECESSORS[1],
            false,
            true,
        ),
        ("mainnet-v2-finalized-v1", &PREDECESSORS[0], true, true),
        ("mainnet-v2-unsigned", &PREDECESSORS[0], false, false),
    ] {
        let (w, g, plan) = if finalized {
            let (w, g, plan, _) = finalized_submission_on(stored, tip);
            (w, g, plan)
        } else {
            let (w, g) = funded_at(stored, u64::from(tip));
            let plan = w.propose(g, "ironwood");
            w.build(g, &plan);
            (w, g, plan)
        };
        let state = payment(g, &plan).unwrap();
        let expiry = state["state"]["steps"][0]["expiry"]["height"].clone();
        let transactions = if finalized {
            serde_json::from_str::<Value>(
                &crate::wallet::pczt_finalize::finalized_get(
                    g,
                    plan["operationId"].as_str().unwrap(),
                )
                .unwrap(),
            )
            .unwrap()["transactions"]
                .clone()
        } else {
            json!([])
        };
        crate::wallet::storage_close(g).unwrap();
        crate::wallet::signer::signer_release(w.token).unwrap();
        if v1 {
            to_v1(&w.path);
        }
        let dir = out.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(&w.path, dir.join("wallet.db")).unwrap();
        std::fs::write(
            out.join(format!("{name}.json")),
            json!({"network":"mainnet","stored":stored.bytes,"accountId":w.account,
                "operationId":plan["operationId"],"expiry":expiry,"phase":state["state"]["phase"],
                "transactions":transactions,"tip":w.tip})
            .to_string(),
        )
        .unwrap();
    }
}

// Writes keyed mainnet wallets for the public SDK test tests/wallet/rebound-keyed-send.test.js
// under KEYED_FIXTURE_DIR: one directory per case holding `wallet.db`, and `<case>.json`
// with the account, recipient, idempotency key and original review. Each wallet is closed
// under one of the two mainnet predecessors (v1 or v2 operation tables) holding one keyed
// payment: `held`, an unsigned PCZT built at H-2 for H-1; or `crossing`, signed bytes
// submitted at H-1 for H. The keyed policy is `keyed`'s, which the SDK test configures.
#[test]
#[ignore = "writes fixtures for tests/wallet/rebound-keyed-send.test.js"]
fn generate_mainnet_keyed_upgrade_fixtures() {
    let out = std::path::PathBuf::from(std::env::var("KEYED_FIXTURE_DIR").unwrap());
    for (index, stored) in PREDECESSORS.iter().enumerate() {
        for v1 in [false, true] {
            for crossing in [false, true] {
                let tip = if crossing { H - 1 } else { H - 2 };
                let (w, g) = funded_at(stored, u64::from(tip));
                let to = super::call(
                    g,
                    "address_next",
                    json!({"accountId":w.account,"request":{"format":"transparent"}}),
                )
                .unwrap()["address"]
                    .clone();
                let key = if crossing { "crossing" } else { "held" };
                let plan = keyed(&w, g, key, &to).unwrap();
                let id = plan["operationId"].as_str().unwrap().to_string();
                let signed = if crossing {
                    finalize_and_submit(&w, g, stored, &plan, tip);
                    signed_bytes(g, &id)
                } else {
                    w.build(g, &plan);
                    vec![]
                };
                crate::wallet::storage_close(g).unwrap();
                crate::wallet::signer::signer_release(w.token).unwrap();
                if v1 {
                    to_v1(&w.path);
                }
                let name = format!(
                    "{}-{}-{}",
                    ["v2", "unscheduled"][index],
                    if v1 { "v1" } else { "v2tables" },
                    key
                );
                let dir = out.join(&name);
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::copy(&w.path, dir.join("wallet.db")).unwrap();
                std::fs::write(
                    out.join(format!("{name}.json")),
                    json!({"stored":stored.bytes,"format":stored.format,"accountId":w.account,
                        "to":to,"amount":"10000","idempotencyKey":key,"plan":plan,
                        "signed":signed,"rows":retained_rows(&w.path, &plan["operationId"]),
                        "tip":tip})
                    .to_string(),
                )
                .unwrap();
            }
        }
    }
}
