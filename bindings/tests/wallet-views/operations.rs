//! Operation storage v2 (#459): the one-way v1 -> v2 upgrade, its crash safety, the v2
//! constraints, and ordinary readers that never see post-quantum (kind 1) operations.
use super::*;
use crate::wallet::operations::{
    CRASH_AT, FAIL_AT, FINALIZED_V1, FINALIZED_V2, PQ_SQL, PROPOSALS_V1, PROPOSALS_V2, VERSION_SQL,
};
use rusqlite::OptionalExtension;
use rusqlite::types::Value as Sql;

/// Exact text dump of a database written by the 077b59e (v1) producer; see
/// `tests/fixtures/sqlite-dump.py` and `operations_v1_fixture_generate`.
const V1: &str = include_str!("../fixtures/operations-v1.sql");
const OPERATION: &str = "ext_wallet_proposals";

fn v1_file() -> String {
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/operations-v1-{}.db", uuid::Uuid::new_v4());
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(V1)
        .unwrap();
    path
}
fn reopen(path: &str) -> std::result::Result<u32, String> {
    crate::wallet::initialize_path(path, "zcash-js-network/1", PARAMS, &[3; 32])
}
fn rows(conn: &rusqlite::Connection, sql: &str) -> Vec<Vec<Sql>> {
    let mut statement = conn.prepare(sql).unwrap();
    let n = statement.column_count();
    statement
        .query_map([], |r| (0..n).map(|i| r.get::<_, Sql>(i)).collect())
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}
fn table_sql(conn: &rusqlite::Connection, name: &str) -> Option<String> {
    conn.query_row(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?1",
        [name],
        |r| r.get(0),
    )
    .optional()
    .unwrap()
}
/// Every ordinary operation row, by its v1 columns and rowids, with the stored digests.
fn ordinary(conn: &rusqlite::Connection) -> Vec<Vec<Vec<Sql>>> {
    [
        "SELECT rowid,sequence,operation,account,plan,policy,revision FROM ext_wallet_proposals ORDER BY rowid",
        "SELECT rowid,operation,step,artifact,txid,bytes,digest FROM ext_wallet_finalized ORDER BY rowid",
        "SELECT rowid,* FROM ext_wallet_proposal_intents ORDER BY rowid",
        "SELECT rowid,* FROM ext_wallet_pczt ORDER BY rowid",
        "SELECT rowid,* FROM ext_wallet_pczt_artifacts ORDER BY rowid",
        "SELECT rowid,* FROM ext_wallet_submission ORDER BY rowid",
        "SELECT rowid,* FROM ext_wallet_attempts ORDER BY rowid",
        "SELECT rowid,* FROM ext_wallet_abandoned ORDER BY rowid",
        "SELECT rowid,* FROM ext_wallet_submission_meta ORDER BY rowid",
    ]
    .iter()
    .map(|sql| rows(conn, sql))
    .collect()
}
fn fk_violations(conn: &rusqlite::Connection) -> i64 {
    conn.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
        r.get(0)
    })
    .unwrap()
}
fn assert_v1(conn: &rusqlite::Connection) {
    assert_eq!(table_sql(conn, OPERATION).as_deref(), Some(PROPOSALS_V1));
    assert_eq!(
        table_sql(conn, "ext_wallet_finalized").as_deref(),
        Some(FINALIZED_V1)
    );
    assert_eq!(table_sql(conn, "ext_wallet_pq_operations"), None);
    assert_eq!(table_sql(conn, "ext_wallet_operations_version"), None);
}
fn assert_v2(conn: &rusqlite::Connection) {
    assert_eq!(table_sql(conn, OPERATION).as_deref(), Some(PROPOSALS_V2));
    assert_eq!(
        table_sql(conn, "ext_wallet_finalized").as_deref(),
        Some(FINALIZED_V2)
    );
    assert_eq!(
        table_sql(conn, "ext_wallet_pq_operations").as_deref(),
        Some(PQ_SQL)
    );
    assert_eq!(
        table_sql(conn, "ext_wallet_operations_version").as_deref(),
        Some(VERSION_SQL)
    );
    assert_eq!(
        rows(conn, "SELECT * FROM ext_wallet_operations_version"),
        vec![vec![Sql::Integer(1), Sql::Integer(2)]]
    );
    assert_eq!(fk_violations(conn), 0);
}
fn the_operation(conn: &rusqlite::Connection) -> String {
    conn.query_row(
        "SELECT lower(hex(operation)) FROM ext_wallet_proposals",
        [],
        |r| r.get(0),
    )
    .unwrap()
}
fn payment(g: u32, command: &str, input: Value) -> std::result::Result<Value, String> {
    crate::wallet::payment::payment_call(g, command, &input.to_string())
        .map(|s| serde_json::from_str(&s).unwrap())
}
fn proposal(g: u32, command: &str, input: Value) -> std::result::Result<Value, String> {
    crate::wallet::proposal::proposal_call(g, command, &input.to_string())
        .map(|s| serde_json::from_str(&s).unwrap())
}

#[test]
fn operations_v1_fixture_upgrades_to_v2_byte_for_byte() {
    let path = v1_file();
    let conn = rusqlite::Connection::open(&path).unwrap();
    assert_v1(&conn);
    let before = ordinary(&conn);
    assert!(
        before[..7].iter().all(|t| !t.is_empty()),
        "fixture covers every ordinary table"
    );
    let operation = the_operation(&conn);
    drop(conn);

    let g = reopen(&path).unwrap();
    let state = payment(g, "payment_get", json!({"operationId":operation})).unwrap();
    assert_eq!(state["state"]["operationId"], json!(operation));
    assert_eq!(
        state["state"]["steps"][0]["attempts"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "the attempt journal survives the rebuild"
    );
    let finalized: Value =
        serde_json::from_str(&crate::wallet::pczt_finalize::finalized_get(g, &operation).unwrap())
            .unwrap();
    assert_eq!(finalized["transactions"].as_array().unwrap().len(), 1);
    let listed = payment(g, "payment_list", json!({"afterSequence":"0","limit":10})).unwrap();
    assert_eq!(listed["items"][0]["operationId"], json!(operation));
    crate::wallet::storage_close(g).unwrap();

    let conn = rusqlite::Connection::open(&path).unwrap();
    assert_v2(&conn);
    assert_eq!(
        ordinary(&conn),
        before,
        "ordinary rows, rowids and digests unchanged"
    );
    assert_eq!(
        rows(&conn, "SELECT DISTINCT kind FROM ext_wallet_proposals"),
        vec![vec![Sql::Integer(0)]]
    );
    assert_eq!(
        rows(&conn, "SELECT DISTINCT source FROM ext_wallet_finalized"),
        vec![vec![Sql::Integer(0)]]
    );
    let digest: (Vec<u8>, Vec<u8>) = conn
        .query_row("SELECT bytes,digest FROM ext_wallet_finalized", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    use sha2::Digest;
    assert_eq!(sha2::Sha256::digest(&digest.0).to_vec(), digest.1);
    assert_eq!(
        hex::encode(&digest.1),
        finalized["transactions"][0]["exactBytesSha256"]
            .as_str()
            .unwrap()
    );
}

#[test]
fn operations_v2_reopen_is_idempotent() {
    let path = v1_file();
    crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    let schema = rows(
        &conn,
        "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name",
    );
    let data = ordinary(&conn);
    let kinds = rows(&conn, "SELECT rowid,kind FROM ext_wallet_proposals");
    drop(conn);
    crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    assert_v2(&conn);
    assert_eq!(
        rows(
            &conn,
            "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name"
        ),
        schema
    );
    assert_eq!(ordinary(&conn), data);
    assert_eq!(
        rows(&conn, "SELECT rowid,kind FROM ext_wallet_proposals"),
        kinds
    );
}

#[test]
fn operations_fresh_wallet_is_v2() {
    let (path, g) = open();
    crate::wallet::storage_close(g).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    assert_v2(&conn);
}

#[test]
fn operations_interrupted_upgrade_leaves_v1_then_upgrades() {
    for step in 1..=5u8 {
        let path = v1_file();
        let conn = rusqlite::Connection::open(&path).unwrap();
        let before = ordinary(&conn);
        drop(conn);
        FAIL_AT.with(|f| f.set(Some(step)));
        let failed = reopen(&path);
        FAIL_AT.with(|f| f.set(None));
        assert_eq!(failed.unwrap_err(), "MIGRATION_REQUIRED", "step {step}");
        let conn = rusqlite::Connection::open(&path).unwrap();
        assert_v1(&conn);
        assert_eq!(ordinary(&conn), before, "step {step}");
        assert_eq!(fk_violations(&conn), 0);
        drop(conn);
        crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
        let conn = rusqlite::Connection::open(&path).unwrap();
        assert_v2(&conn);
        assert_eq!(ordinary(&conn), before, "step {step}");
    }
}

/// A power loss mid-rebuild: the file and its rollback journal as they are on disk at each
/// step. SQLite rolls the hot journal back on the next open, leaving exactly v1.
#[test]
fn operations_crash_mid_upgrade_rolls_back_to_v1() {
    for step in 2..=5u8 {
        let path = v1_file();
        let conn = rusqlite::Connection::open(&path).unwrap();
        let before = ordinary(&conn);
        drop(conn);
        let crashed = format!("{path}.crash{step}");
        CRASH_AT.with(|c| *c.borrow_mut() = Some((step, crashed.clone())));
        let g = reopen(&path);
        CRASH_AT.with(|c| *c.borrow_mut() = None);
        crate::wallet::storage_close(g.unwrap()).unwrap();
        assert!(
            std::path::Path::new(&format!("{crashed}-journal")).exists(),
            "a hot journal exists at step {step}"
        );
        let conn = rusqlite::Connection::open(&crashed).unwrap();
        let check: String = conn
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(check, "ok");
        assert_v1(&conn);
        assert_eq!(ordinary(&conn), before, "step {step}");
        drop(conn);
        crate::wallet::storage_close(reopen(&crashed).unwrap()).unwrap();
        let conn = rusqlite::Connection::open(&crashed).unwrap();
        assert_v2(&conn);
        assert_eq!(ordinary(&conn), before, "step {step}");
    }
}

fn pq_root(conn: &rusqlite::Connection, operation: &[u8], account: &[u8]) {
    conn.execute(
        "INSERT INTO ext_wallet_proposals(sequence,operation,account,plan,policy,revision,kind) VALUES((SELECT COALESCE(MAX(sequence),0)+1 FROM ext_wallet_proposals),?1,?2,NULL,'{}','r',1)",
        rusqlite::params![operation, account],
    )
    .unwrap();
}

#[test]
fn operations_v2_constraints() {
    let path = v1_file();
    crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    let account: Vec<u8> = conn
        .query_row("SELECT account FROM ext_wallet_proposals", [], |r| r.get(0))
        .unwrap();
    let ordinary_op: Vec<u8> = conn
        .query_row("SELECT operation FROM ext_wallet_proposals", [], |r| {
            r.get(0)
        })
        .unwrap();
    let insert = |op: u8, plan: Option<&[u8]>, kind: Sql| {
        conn.execute(
            "INSERT INTO ext_wallet_proposals(sequence,operation,account,plan,policy,revision,kind) VALUES((SELECT MAX(sequence)+1 FROM ext_wallet_proposals),?1,?2,?3,'{}','r',?4)",
            rusqlite::params![vec![op; 32], account, plan, kind],
        )
    };
    assert!(
        insert(1, Some(b"plan"), Sql::Integer(1)).is_err(),
        "kind 1 with a plan"
    );
    assert!(
        insert(2, None, Sql::Integer(0)).is_err(),
        "kind 0 without a plan"
    );
    assert!(
        insert(3, Some(b"plan"), Sql::Integer(2)).is_err(),
        "unknown kind"
    );
    assert!(insert(4, None, Sql::Null).is_err(), "kind is required");
    assert!(insert(5, Some(b"plan"), Sql::Real(0.5)).is_err());
    insert(6, None, Sql::Integer(1)).unwrap();

    let pq = |op: &[u8],
              payment: u8,
              route: &str,
              review: &str,
              exposure: i64,
              reply: Option<Vec<u8>>| {
        conn.execute(
            "INSERT INTO ext_wallet_pq_operations(operation,payment,route,review,exposure,reply) VALUES(?1,?2,?3,?4,?5,?6)",
            rusqlite::params![op, vec![payment; 16], route, review, exposure, reply],
        )
    };
    assert!(
        pq(&ordinary_op, 1, "bonsai-bonsai", "{}", 0, None).is_err(),
        "root must be kind 1"
    );
    assert!(
        pq(&[7; 32], 1, "bonsai-bonsai", "{}", 0, None).is_err(),
        "root must exist"
    );
    assert!(
        pq(&[6; 32], 1, "bonsai-sapling", "{}", 0, None).is_err(),
        "route"
    );
    assert!(
        pq(&[6; 32], 1, "bonsai-bonsai", "not json", 0, None).is_err(),
        "review JSON"
    );
    assert!(
        pq(
            &[6; 32],
            1,
            "bonsai-bonsai",
            &format!("\"{}\"", "a".repeat(16383)),
            0,
            None
        )
        .is_err(),
        "review size"
    );
    assert!(
        pq(&[6; 32], 1, "bonsai-bonsai", "{}", 3, None).is_err(),
        "exposure"
    );
    assert!(
        pq(&[6; 32], 1, "bonsai-bonsai", "{}", 0, Some(vec![0; 31])).is_err(),
        "reply size"
    );
    pq(&[6; 32], 1, "ironwood-bonsai", "{}", 2, Some(vec![0; 32])).unwrap();
    insert(8, None, Sql::Integer(1)).unwrap();
    assert!(
        pq(&[8; 32], 1, "bonsai-transparent", "{}", 0, None).is_err(),
        "payment is unique"
    );
    pq(&[8; 32], 2, "bonsai-transparent", "{}", 1, None).unwrap();
    assert!(
        conn.execute(
            "UPDATE ext_wallet_proposals SET kind=0,plan=X'00' WHERE operation=?1",
            [vec![6u8; 32]]
        )
        .is_err(),
        "a referenced root cannot change kind"
    );

    let finalized = |op: &[u8], step: i64, bytes: Option<&[u8]>, source: Sql| {
        conn.execute(
            "INSERT INTO ext_wallet_finalized(operation,step,artifact,txid,bytes,digest,source) VALUES(?1,?2,NULL,zeroblob(32),?3,zeroblob(32),?4)",
            rusqlite::params![op, step, bytes, source],
        )
    };
    assert!(
        finalized(&[6; 32], 0, Some(b"tx"), Sql::Integer(1)).is_err(),
        "source 1 keeps no bytes"
    );
    assert!(
        finalized(&[6; 32], 0, None, Sql::Integer(0)).is_err(),
        "source 0 keeps bytes"
    );
    assert!(finalized(&[6; 32], 0, None, Sql::Integer(2)).is_err());
    assert!(finalized(&[6; 32], 0, None, Sql::Null).is_err());
    assert!(
        conn.execute("INSERT INTO ext_wallet_finalized(operation,step,artifact,txid,bytes,digest,source) VALUES(?1,0,NULL,NULL,NULL,zeroblob(32),1)", [vec![6u8; 32]]).is_err(),
        "txid is always required"
    );
    assert!(
        conn.execute("INSERT INTO ext_wallet_finalized(operation,step,artifact,txid,bytes,digest,source) VALUES(?1,0,NULL,zeroblob(32),NULL,NULL,1)", [vec![6u8; 32]]).is_err(),
        "digest is always required"
    );
    finalized(&[6; 32], 0, None, Sql::Integer(1)).unwrap();
    finalized(&[6; 32], 1, Some(b"tx"), Sql::Integer(0)).unwrap();
    assert_eq!(fk_violations(&conn), 0);
    drop(conn);
    // The constrained rows are admitted on reopen.
    crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
}

#[test]
fn operations_ordinary_readers_refuse_pq_rows() {
    let path = v1_file();
    crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    let (ordinary_op, account): (String, Vec<u8>) = conn
        .query_row(
            "SELECT lower(hex(operation)),account FROM ext_wallet_proposals",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let pq = [9u8; 32];
    pq_root(&conn, &pq, &account);
    conn.execute("INSERT INTO ext_wallet_pq_operations(operation,payment,route,review,exposure) VALUES(?1,zeroblob(16),'bonsai-bonsai','{}',0)", [&pq[..]]).unwrap();
    conn.execute("INSERT INTO ext_wallet_finalized(operation,step,artifact,txid,bytes,digest,source) VALUES(?1,0,NULL,zeroblob(32),NULL,zeroblob(32),1)", [&pq[..]]).unwrap();
    let tables = [
        "ext_wallet_proposals",
        "ext_wallet_finalized",
        "ext_wallet_abandoned",
        "ext_wallet_submission",
        "ext_wallet_attempts",
        "ext_wallet_pq_operations",
    ];
    let snapshot = |conn: &rusqlite::Connection| -> Vec<Vec<Vec<Sql>>> {
        tables
            .iter()
            .map(|t| rows(conn, &format!("SELECT rowid,* FROM {t} ORDER BY rowid")))
            .collect()
    };
    let before = snapshot(&conn);
    drop(conn);
    let id = hex::encode(pq);
    let g = reopen(&path).unwrap();

    let listed = payment(g, "payment_list", json!({"afterSequence":"0","limit":10})).unwrap();
    assert_eq!(
        listed["items"],
        json!([{"sequence":"1","operationId":ordinary_op}])
    );
    assert_eq!(
        listed["highWater"], "2",
        "the shared sequence still advances"
    );
    let listed = proposal(g, "proposal_list", json!({"afterSequence":"0","limit":10})).unwrap();
    assert_eq!(
        listed["items"],
        json!([{"sequence":"1","operationId":ordinary_op}])
    );
    assert_eq!(
        proposal(g, "proposal_get", json!({"operationId":id})).unwrap(),
        Value::Null
    );
    assert_eq!(
        payment(g, "payment_get", json!({"operationId":id})).unwrap(),
        Value::Null
    );
    assert_eq!(
        crate::wallet::pczt_finalize::finalized_get(g, &id).unwrap_err(),
        "OPERATION_NOT_FOUND"
    );
    assert_eq!(
        payment(g, "payment_abandon", json!({"operationId":id})).unwrap_err(),
        "OPERATION_NOT_FOUND"
    );
    assert_eq!(
        payment(
            g,
            "payment_reconcile",
            json!({"operationId":id,"wallTimeMs":1})
        )
        .unwrap_err(),
        "OPERATION_NOT_FOUND"
    );
    assert_eq!(
        crate::wallet::pczt_build::pczt_build_call(g, "pczt_build", &json!({"operationId":id,"proposalId":"00".repeat(32),"reviewCommitment":"00".repeat(32)}).to_string()).unwrap_err(),
        "OPERATION_NOT_FOUND"
    );
    assert_eq!(
        crate::wallet::pczt_build::pczt_build_call(
            g,
            "pczt_get_artifact",
            &json!({"operationId":id}).to_string()
        )
        .unwrap_err(),
        "OPERATION_NOT_FOUND"
    );
    // The ordinary operation is unaffected.
    assert_eq!(
        payment(g, "payment_get", json!({"operationId":ordinary_op})).unwrap()["state"]["operationId"],
        json!(ordinary_op)
    );
    crate::wallet::storage_close(g).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    assert_eq!(snapshot(&conn), before, "refusals write nothing");
}

#[test]
fn operations_pq_root_blocks_account_removal() {
    let (path, g) = open();
    let account = call(g, "account_import", fixture(3)).unwrap();
    let uuid = uuid::Uuid::parse_str(account["id"].as_str().unwrap()).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    pq_root(&conn, &[5; 32], uuid.as_bytes());
    let remove = || {
        crate::wallet::account_lifecycle::account_lifecycle_call(
            g,
            "account_remove",
            &json!({"accountId":account["id"],"acknowledge":"deletes-local-history"}).to_string(),
        )
    };
    assert_eq!(remove().unwrap_err(), "OPERATION_PENDING");
    conn.execute("DELETE FROM ext_wallet_proposals WHERE kind=1", [])
        .unwrap();
    remove().unwrap();
    crate::wallet::storage_close(g).unwrap();
}

#[test]
fn operations_admission_rejects_tampered_storage() {
    let tampered = |sql: &str| {
        let path = v1_file();
        crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
        conn.execute_batch(sql).unwrap();
        drop(conn);
        reopen(&path).unwrap_err()
    };
    let mismatch = "SCHEMA_MISMATCH";
    // v2 tables without the version table, and the version table over v1 tables.
    assert_eq!(
        tampered("DROP TABLE ext_wallet_operations_version"),
        mismatch
    );
    assert_eq!(
        tampered(&format!(
            "DROP TABLE ext_wallet_pq_operations; DROP TABLE ext_wallet_finalized; {FINALIZED_V1}"
        )),
        mismatch
    );
    assert_eq!(
        tampered(&format!(
            "DROP TABLE ext_wallet_pq_operations; ALTER TABLE ext_wallet_proposals RENAME TO old; {PROPOSALS_V1}; {PQ_SQL}; DROP TABLE old"
        )),
        mismatch
    );
    assert_eq!(tampered("DROP TABLE ext_wallet_pq_operations"), mismatch);
    assert_eq!(
        tampered("DELETE FROM ext_wallet_operations_version"),
        mismatch
    );
    assert_eq!(
        tampered("ALTER TABLE ext_wallet_pq_operations ADD COLUMN extra TEXT"),
        mismatch
    );
    assert_eq!(
        tampered("ALTER TABLE ext_wallet_proposals ADD COLUMN extra TEXT"),
        mismatch
    );
    assert_eq!(
        tampered("CREATE INDEX extra ON ext_wallet_pq_operations(route)"),
        mismatch
    );
    assert_eq!(
        tampered(
            "DROP TABLE ext_wallet_pq_operations; CREATE TABLE ext_wallet_pq_operations(operation BLOB PRIMARY KEY NOT NULL,kind INTEGER NOT NULL DEFAULT 1,payment BLOB NOT NULL UNIQUE,route TEXT NOT NULL,review TEXT NOT NULL,exposure INTEGER NOT NULL,reply BLOB,FOREIGN KEY(operation,kind) REFERENCES ext_wallet_proposals(operation,kind))"
        ),
        mismatch,
        "loosened constraints"
    );
    assert_eq!(
        tampered(
            "PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql=replace(sql,'kind IN (0,1)','kind IN (0,1,2)') WHERE name='ext_wallet_proposals'; PRAGMA writable_schema=OFF;"
        ),
        mismatch
    );
    // A v1 file with v2 pieces is not admitted either.
    let path = v1_file();
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(VERSION_SQL).unwrap();
    drop(conn);
    assert_eq!(reopen(&path).unwrap_err(), mismatch);
}

/// Upgrades a copy of any v1 wallet file on this test network (for example the gunzipped
/// RC4 fixtures in `tests/fixtures/nu7`), checking ordinary rows and foreign keys.
#[test]
#[ignore = "needs OPERATIONS_V1_DB, a disposable copy of a v1 wallet file"]
fn operations_upgrades_external_v1_file() {
    let path = std::env::var("OPERATIONS_V1_DB").unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    assert_v1(&conn);
    let before = ordinary(&conn);
    drop(conn);
    crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
    crate::wallet::storage_close(reopen(&path).unwrap()).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    assert_v2(&conn);
    assert_eq!(ordinary(&conn), before);
}
