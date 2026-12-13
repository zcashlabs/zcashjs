//! Operation storage v2 (#459): one operation root for ordinary (kind 0) and post-quantum
//! (kind 1) payments, and finalized rows whose signed bytes are retained here (source 0) or
//! owned by the engine (source 1).
//!
//! The v1 → v2 upgrade is one-way. It rebuilds `ext_wallet_proposals` and
//! `ext_wallet_finalized` following SQLite's documented table-rebuild procedure
//! (<https://sqlite.org/lang_altertable.html#otheralter>) with foreign keys disabled outside
//! a single write transaction, and commits only after `PRAGMA foreign_key_check` is empty.
//! The recreated tables use the exact producer SQL (no `RENAME`, which would rewrite the
//! stored SQL text), so schema admission stays exact. The version row is written in the same
//! transaction, so a file is either entirely v1 or entirely v2.
use rusqlite::{Connection, OptionalExtension};

/// The version table; present (with its single row at 2) only on v2 storage.
pub(super) const VERSION: &str = "ext_wallet_operations_version";
pub(super) const VERSION_SQL: &str = "CREATE TABLE ext_wallet_operations_version(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL CHECK(version=2))";

pub(super) const PROPOSALS_V1: &str = "CREATE TABLE ext_wallet_proposals(sequence INTEGER PRIMARY KEY CHECK(sequence>0),operation BLOB NOT NULL UNIQUE CHECK(typeof(operation)='blob' AND length(operation)=32),account BLOB NOT NULL CHECK(typeof(account)='blob' AND length(account)=16),plan BLOB NOT NULL CHECK(typeof(plan)='blob' AND length(plan)>0 AND length(plan)<=2097152),policy TEXT NOT NULL CHECK(typeof(policy)='text' AND length(policy)<=16384),revision TEXT NOT NULL CHECK(typeof(revision)='text' AND length(revision)<=64))";
pub(super) const PROPOSALS_V2: &str = "CREATE TABLE ext_wallet_proposals(sequence INTEGER PRIMARY KEY CHECK(sequence>0),operation BLOB NOT NULL UNIQUE CHECK(typeof(operation)='blob' AND length(operation)=32),account BLOB NOT NULL CHECK(typeof(account)='blob' AND length(account)=16),plan BLOB CHECK(plan IS NULL OR (typeof(plan)='blob' AND length(plan)>0 AND length(plan)<=2097152)),policy TEXT NOT NULL CHECK(typeof(policy)='text' AND length(policy)<=16384),revision TEXT NOT NULL CHECK(typeof(revision)='text' AND length(revision)<=64),kind INTEGER NOT NULL CHECK(typeof(kind)='integer' AND kind IN (0,1)),UNIQUE(operation,kind),CHECK((kind=0 AND plan IS NOT NULL) OR (kind=1 AND plan IS NULL)))";

pub(super) const FINALIZED_V1: &str = "CREATE TABLE ext_wallet_finalized(operation BLOB NOT NULL REFERENCES ext_wallet_proposals(operation) CHECK(typeof(operation)='blob' AND length(operation)=32),step INTEGER NOT NULL CHECK(step>=0 AND step<=4294967295),artifact TEXT CHECK(artifact IS NULL OR (typeof(artifact)='text' AND length(artifact)=64)),txid BLOB NOT NULL CHECK(typeof(txid)='blob' AND length(txid)=32),bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes)>0 AND length(bytes)<=4194304),digest BLOB NOT NULL CHECK(typeof(digest)='blob' AND length(digest)=32),PRIMARY KEY(operation,step))";
pub(super) const FINALIZED_V2: &str = "CREATE TABLE ext_wallet_finalized(operation BLOB NOT NULL REFERENCES ext_wallet_proposals(operation) CHECK(typeof(operation)='blob' AND length(operation)=32),step INTEGER NOT NULL CHECK(step>=0 AND step<=4294967295),artifact TEXT CHECK(artifact IS NULL OR (typeof(artifact)='text' AND length(artifact)=64)),txid BLOB NOT NULL CHECK(typeof(txid)='blob' AND length(txid)=32),bytes BLOB CHECK(bytes IS NULL OR (typeof(bytes)='blob' AND length(bytes)>0 AND length(bytes)<=4194304)),digest BLOB NOT NULL CHECK(typeof(digest)='blob' AND length(digest)=32),source INTEGER NOT NULL CHECK(typeof(source)='integer' AND source IN (0,1)),PRIMARY KEY(operation,step),CHECK((source=0 AND bytes IS NOT NULL) OR (source=1 AND bytes IS NULL)))";

/// Post-quantum operation details. The composite key binds each row to a kind-1 root.
pub(super) const PQ: &str = "ext_wallet_pq_operations";
pub(super) const PQ_SQL: &str = "CREATE TABLE ext_wallet_pq_operations(operation BLOB PRIMARY KEY NOT NULL CHECK(typeof(operation)='blob' AND length(operation)=32),kind INTEGER NOT NULL DEFAULT 1 CHECK(kind=1),payment BLOB NOT NULL UNIQUE CHECK(typeof(payment)='blob' AND length(payment)=16),route TEXT NOT NULL CHECK(route IN ('ironwood-bonsai','bonsai-bonsai','bonsai-ironwood','bonsai-transparent')),review TEXT NOT NULL CHECK(typeof(review)='text' AND json_valid(review) AND length(review)<=16384),exposure INTEGER NOT NULL CHECK(typeof(exposure)='integer' AND exposure IN (0,1,2)),reply BLOB CHECK(reply IS NULL OR (typeof(reply)='blob' AND length(reply)=32)),FOREIGN KEY(operation,kind) REFERENCES ext_wallet_proposals(operation,kind))";

/// The automatic indexes each v2 table owns, for exact admission.
pub(super) const V2_INDEXES: [(&str, &str); 5] = [
    (
        "sqlite_autoindex_ext_wallet_proposals_1",
        "ext_wallet_proposals",
    ),
    (
        "sqlite_autoindex_ext_wallet_proposals_2",
        "ext_wallet_proposals",
    ),
    (
        "sqlite_autoindex_ext_wallet_finalized_1",
        "ext_wallet_finalized",
    ),
    ("sqlite_autoindex_ext_wallet_pq_operations_1", PQ),
    ("sqlite_autoindex_ext_wallet_pq_operations_2", PQ),
];

// Test hooks at numbered steps of the rebuild: `FAIL_AT` aborts there; `CRASH_AT` copies
// the database file and its rollback journal aside first, as a power loss would leave them.
#[cfg(test)]
thread_local! {
    pub(crate) static FAIL_AT: std::cell::Cell<Option<u8>> = const { std::cell::Cell::new(None) };
    pub(crate) static CRASH_AT: std::cell::RefCell<Option<(u8, String)>> = const { std::cell::RefCell::new(None) };
}
#[cfg(test)]
fn fault(conn: &Connection, step: u8) -> rusqlite::Result<()> {
    CRASH_AT.with(|c| {
        if let Some((at, out)) = c.borrow().as_ref()
            && *at == step
        {
            let path = conn.path().expect("file database");
            std::fs::copy(path, out).unwrap();
            let journal = format!("{path}-journal");
            if std::path::Path::new(&journal).exists() {
                std::fs::copy(&journal, format!("{out}-journal")).unwrap();
            }
        }
    });
    if FAIL_AT.with(|f| f.get()) == Some(step) {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_ABORT),
            Some("injected upgrade fault".into()),
        ));
    }
    Ok(())
}
#[cfg(not(test))]
fn fault(_: &Connection, _: u8) -> rusqlite::Result<()> {
    Ok(())
}

fn exists(conn: &Connection, name: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
        [name],
        |r| r.get(0),
    )
}

/// Whether the file already holds v2 operation storage.
pub(super) fn is_v2(conn: &Connection) -> rusqlite::Result<bool> {
    exists(conn, VERSION)
}

/// Checks the version row of v2 storage (admission has already checked its SQL).
pub(super) fn validate(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT count(*)=1 AND min(id)=1 AND min(version)=2 FROM ext_wallet_operations_version",
        [],
        |r| r.get(0),
    )
}

/// Upgrades v1 operation storage to v2, once. Runs after every extension table exists and
/// before the wallet is exposed. A no-op on v2.
pub(super) fn upgrade(conn: &mut Connection) -> Result<(), String> {
    if is_v2(conn).map_err(|_| "STORAGE_INIT_FAILED")? {
        return Ok(());
    }
    // Step 1: foreign keys can only be toggled outside a transaction.
    conn.execute_batch("PRAGMA foreign_keys=OFF")
        .map_err(|_| "STORAGE_INIT_FAILED")?;
    let result = rebuild(conn);
    // Step 12: always restore enforcement on this connection, success or not.
    let restored = conn
        .execute_batch("PRAGMA foreign_keys=ON")
        .and_then(|()| conn.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0)));
    result?;
    match restored {
        Ok(1) => Ok(()),
        _ => Err("STORAGE_POLICY_FAILED".into()),
    }
}

fn rebuild(conn: &mut Connection) -> Result<(), String> {
    match rebuild_once(conn) {
        Ok(result) => result.map_err(Into::into),
        // Nothing was committed: the file is still v1, and the next open retries.
        Err(_) => Err("MIGRATION_REQUIRED".into()),
    }
}

fn rebuild_once(conn: &mut Connection) -> rusqlite::Result<Result<(), &'static str>> {
    {
        // Step 2: one write transaction for the whole rebuild.
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if tx.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))? != 0 {
            return Ok(Err("STORAGE_INIT_FAILED"));
        }
        // Only the exact v1 producer shapes are rebuilt.
        for (name, sql) in [
            ("ext_wallet_proposals", PROPOSALS_V1),
            ("ext_wallet_finalized", FINALIZED_V1),
        ] {
            let actual: Option<String> = tx
                .query_row(
                    "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?1",
                    [name],
                    |r| r.get(0),
                )
                .optional()?;
            if actual.as_deref() != Some(sql) {
                return Ok(Err("SCHEMA_MISMATCH"));
            }
        }
        // Steps 3-4: no indexes, triggers or views are attached to either table beyond their
        // automatic indexes (admission refuses any other object), so none need recreating.
        // Copy every row, with its rowid, into temporary tables.
        tx.execute_batch(
            "CREATE TEMP TABLE ext_upgrade_proposals AS SELECT rowid AS r,sequence,operation,account,plan,policy,revision FROM main.ext_wallet_proposals;
             CREATE TEMP TABLE ext_upgrade_finalized AS SELECT rowid AS r,operation,step,artifact,txid,bytes,digest FROM main.ext_wallet_finalized;",
        )?;
        fault(&tx, 1)?;
        // Steps 5-6: drop the old tables (children first) and create the v2 shapes under
        // their own names, so the stored SQL is the exact producer text.
        tx.execute_batch(
            "DROP TABLE main.ext_wallet_finalized; DROP TABLE main.ext_wallet_proposals;",
        )?;
        tx.execute_batch(PROPOSALS_V2)?;
        tx.execute_batch(FINALIZED_V2)?;
        fault(&tx, 2)?;
        // Step 7: ordinary rows, byte for byte.
        tx.execute_batch(
            "INSERT INTO main.ext_wallet_proposals(rowid,sequence,operation,account,plan,policy,revision,kind) SELECT r,sequence,operation,account,plan,policy,revision,0 FROM temp.ext_upgrade_proposals ORDER BY r;
             INSERT INTO main.ext_wallet_finalized(rowid,operation,step,artifact,txid,bytes,digest,source) SELECT r,operation,step,artifact,txid,bytes,digest,0 FROM temp.ext_upgrade_finalized ORDER BY r;",
        )?;
        fault(&tx, 3)?;
        let copied: bool = tx.query_row(
            "SELECT (SELECT count(*) FROM temp.ext_upgrade_proposals)=(SELECT count(*) FROM main.ext_wallet_proposals) AND (SELECT count(*) FROM temp.ext_upgrade_finalized)=(SELECT count(*) FROM main.ext_wallet_finalized)",
            [],
            |r| r.get(0),
        )?;
        tx.execute_batch(
            "DROP TABLE temp.ext_upgrade_proposals; DROP TABLE temp.ext_upgrade_finalized;",
        )?;
        tx.execute_batch(PQ_SQL)?;
        tx.execute_batch(VERSION_SQL)?;
        tx.execute("INSERT INTO ext_wallet_operations_version VALUES(1,2)", [])?;
        fault(&tx, 4)?;
        // Step 10: every reference, including the unchanged dependents, must still resolve.
        let violations: i64 =
            tx.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
                r.get(0)
            })?;
        if !copied || violations != 0 {
            return Ok(Err("MIGRATION_REQUIRED"));
        }
        fault(&tx, 5)?;
        // Step 11.
        tx.commit()?;
        Ok(Ok(()))
    }
}

/// Creates the v1 table shapes on an empty file; [`upgrade`] then brings them to v2. New
/// files thus take the same path as existing ones.
pub(super) fn create_v1(conn: &Connection, name: &str) -> Result<(), String> {
    let sql = match name {
        "ext_wallet_proposals" => PROPOSALS_V1,
        "ext_wallet_finalized" => FINALIZED_V1,
        _ => return Err("STORAGE_INIT_FAILED".into()),
    };
    if is_v2(conn).map_err(|_| "STORAGE_INIT_FAILED")? {
        // A v2 file always holds both tables; admission refuses one without them.
        return Err("SCHEMA_MISMATCH".into());
    }
    conn.execute_batch(sql)
        .map_err(|_| "STORAGE_INIT_FAILED".into())
}
