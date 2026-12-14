//! Operation storage v2 (#459): one operation root for ordinary (kind 0) and post-quantum
//! (kind 1) payments, and finalized rows whose signed bytes are retained here (source 0) or
//! owned by the engine (source 1).
//!
//! The v1 -> v2 upgrade is one-way. It follows SQLite's table-rebuild procedure
//! (<https://sqlite.org/lang_altertable.html#otheralter>): foreign keys off outside one
//! write transaction; the two tables are renamed to staging names with
//! `legacy_alter_table=ON` (so no other table's SQL is rewritten), recreated from the exact
//! producer SQL, filled by a streamed `INSERT ... SELECT` in the main database (bounded
//! memory: rows pass through the page cache, which spills to the rollback journal), and
//! committed only after `PRAGMA foreign_key_check` is empty. The storage version is the
//! exact shape itself: `ext_wallet_proposals` with the v2 SQL is v2, and admission then
//! requires the complete v2 operation inventory.
use rusqlite::{Connection, OptionalExtension};

pub(super) const PROPOSALS_V1: &str = "CREATE TABLE ext_wallet_proposals(sequence INTEGER PRIMARY KEY CHECK(sequence>0),operation BLOB NOT NULL UNIQUE CHECK(typeof(operation)='blob' AND length(operation)=32),account BLOB NOT NULL CHECK(typeof(account)='blob' AND length(account)=16),plan BLOB NOT NULL CHECK(typeof(plan)='blob' AND length(plan)>0 AND length(plan)<=2097152),policy TEXT NOT NULL CHECK(typeof(policy)='text' AND length(policy)<=16384),revision TEXT NOT NULL CHECK(typeof(revision)='text' AND length(revision)<=64))";
pub(super) const PROPOSALS_V2: &str = "CREATE TABLE ext_wallet_proposals(sequence INTEGER PRIMARY KEY CHECK(sequence>0),operation BLOB NOT NULL UNIQUE CHECK(typeof(operation)='blob' AND length(operation)=32),account BLOB NOT NULL CHECK(typeof(account)='blob' AND length(account)=16),plan BLOB CHECK(plan IS NULL OR (typeof(plan)='blob' AND length(plan)>0 AND length(plan)<=2097152)),policy TEXT NOT NULL CHECK(typeof(policy)='text' AND length(policy)<=16384),revision TEXT NOT NULL CHECK(typeof(revision)='text' AND length(revision)<=64),kind INTEGER NOT NULL CHECK(typeof(kind)='integer' AND kind IN (0,1)),UNIQUE(operation,kind),CHECK((kind=0 AND plan IS NOT NULL) OR (kind=1 AND plan IS NULL)))";

pub(super) const FINALIZED_V1: &str = "CREATE TABLE ext_wallet_finalized(operation BLOB NOT NULL REFERENCES ext_wallet_proposals(operation) CHECK(typeof(operation)='blob' AND length(operation)=32),step INTEGER NOT NULL CHECK(step>=0 AND step<=4294967295),artifact TEXT CHECK(artifact IS NULL OR (typeof(artifact)='text' AND length(artifact)=64)),txid BLOB NOT NULL CHECK(typeof(txid)='blob' AND length(txid)=32),bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes)>0 AND length(bytes)<=4194304),digest BLOB NOT NULL CHECK(typeof(digest)='blob' AND length(digest)=32),PRIMARY KEY(operation,step))";
pub(super) const FINALIZED_V2: &str = "CREATE TABLE ext_wallet_finalized(operation BLOB NOT NULL CHECK(typeof(operation)='blob' AND length(operation)=32),step INTEGER NOT NULL CHECK(step>=0 AND step<=4294967295),artifact TEXT CHECK(artifact IS NULL OR (typeof(artifact)='text' AND length(artifact)=64)),txid BLOB NOT NULL CHECK(typeof(txid)='blob' AND length(txid)=32),bytes BLOB CHECK(bytes IS NULL OR (typeof(bytes)='blob' AND length(bytes)>0 AND length(bytes)<=4194304)),digest BLOB NOT NULL CHECK(typeof(digest)='blob' AND length(digest)=32),source INTEGER NOT NULL CHECK(typeof(source)='integer' AND source IN (0,1)),PRIMARY KEY(operation,step),FOREIGN KEY(operation,source) REFERENCES ext_wallet_proposals(operation,kind),CHECK((source=0 AND bytes IS NOT NULL) OR (source=1 AND bytes IS NULL)))";

/// Post-quantum operation details. The composite key binds each row to a kind-1 root.
pub(super) const PQ: &str = "ext_wallet_pq_operations";
pub(super) const PQ_SQL: &str = "CREATE TABLE ext_wallet_pq_operations(operation BLOB PRIMARY KEY NOT NULL CHECK(typeof(operation)='blob' AND length(operation)=32),kind INTEGER NOT NULL DEFAULT 1 CHECK(kind=1),payment BLOB NOT NULL UNIQUE CHECK(typeof(payment)='blob' AND length(payment)=16),route TEXT NOT NULL CHECK(route IN ('ironwood-bonsai','bonsai-bonsai','bonsai-ironwood','bonsai-transparent')),review TEXT NOT NULL CHECK(typeof(review)='text' AND length(CAST(review AS BLOB))<=16384 AND instr(CAST(review AS BLOB),X'00')=0 AND json_valid(review) AND json_type(review)='object'),exposure INTEGER NOT NULL CHECK(typeof(exposure)='integer' AND exposure IN (0,1,2)),reply BLOB CHECK(reply IS NULL OR (typeof(reply)='blob' AND length(reply)=32)),FOREIGN KEY(operation,kind) REFERENCES ext_wallet_proposals(operation,kind))";
/// The association, route and consented review never change once written; only the
/// exposure and reply journal facts advance.
pub(super) const PQ_IMMUTABLE: &str = "ext_wallet_pq_operations_immutable";
pub(super) const PQ_IMMUTABLE_SQL: &str = "CREATE TRIGGER ext_wallet_pq_operations_immutable BEFORE UPDATE OF operation,kind,payment,route,review ON ext_wallet_pq_operations BEGIN SELECT RAISE(ABORT,'immutable'); END";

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

// Test hooks at numbered steps of the rebuild: `FAIL_AT` aborts there (step 6 fails the
// post-commit foreign-key restoration instead); `CRASH_AT` spills dirty pages and copies the
// database file and its rollback journal aside first, as a power loss would leave them.
#[cfg(test)]
thread_local! {
    pub(crate) static FAIL_AT: std::cell::Cell<Option<u8>> = const { std::cell::Cell::new(None) };
    pub(crate) static CRASH_AT: std::cell::RefCell<Option<(u8, String)>> = const { std::cell::RefCell::new(None) };
}
#[cfg(test)]
fn fault(conn: &Connection, step: u8) -> rusqlite::Result<()> {
    CRASH_AT.with(|c| -> rusqlite::Result<()> {
        if let Some((at, out)) = c.borrow().as_ref()
            && *at == step
        {
            // Write every dirty page to the file now, as a full cache would: the journal
            // header is synced first, so the copy holds a hot journal and a changed file.
            conn.cache_flush()?;
            let path = conn.path().expect("file database");
            std::fs::copy(path, out).unwrap();
            std::fs::copy(format!("{path}-journal"), format!("{out}-journal")).unwrap();
        }
        Ok(())
    })?;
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

fn table_sql(conn: &Connection, name: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?1",
        [name],
        |r| r.get(0),
    )
    .optional()
}

/// Whether the file holds v2 operation storage: its root has the exact v2 shape.
pub(super) fn is_v2(conn: &Connection) -> rusqlite::Result<bool> {
    Ok(table_sql(conn, "ext_wallet_proposals")?.as_deref() == Some(PROPOSALS_V2))
}

/// The SDK code for a SQLite failure during the rebuild. Resource, contention and storage
/// failures keep their own codes; anything else is a failed migration.
fn code(error: &rusqlite::Error) -> &'static str {
    use rusqlite::ErrorCode::*;
    match error.sqlite_error_code() {
        Some(DatabaseBusy | DatabaseLocked) => "STORAGE_BUSY",
        Some(OutOfMemory | TooBig) => "RESOURCE_LIMIT",
        Some(DiskFull) => "STORAGE_QUOTA",
        Some(SystemIoFailure | DatabaseCorrupt | NotADatabase | CannotOpen | ReadOnly) => {
            "STORAGE_ERROR"
        }
        _ => "MIGRATION_REQUIRED",
    }
}

/// Upgrades v1 operation storage to v2, once. Runs after every extension table exists and
/// before the wallet is exposed. A no-op on v2. On any failure before the commit the
/// transaction rolls back and the operation tables stay v1; the one failure after the
/// commit (restoring foreign-key enforcement) leaves v2 and closes the connection unexposed.
pub(super) fn upgrade(conn: &mut Connection) -> Result<(), String> {
    if is_v2(conn).map_err(|e| code(&e))? {
        return Ok(());
    }
    // The rebuild relies on the initializer's exclusive claim of a file (wallet.rs `claim`).
    if conn.path().is_some_and(|p| !p.is_empty()) {
        let mode: String = conn
            .query_row("PRAGMA locking_mode", [], |r| r.get(0))
            .map_err(|e| code(&e))?;
        if !mode.eq_ignore_ascii_case("exclusive") {
            return Err("STORAGE_BUSY".into());
        }
    }
    let legacy: i64 = conn
        .query_row("PRAGMA legacy_alter_table", [], |r| r.get(0))
        .map_err(|e| code(&e))?;
    // Step 1: foreign keys can only be toggled outside a transaction.
    conn.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;")
        .map_err(|e| code(&e))?;
    let result = rebuild(conn);
    // Step 12: always restore enforcement on this connection, success or not.
    let restored = conn
        .execute_batch(&format!(
            "PRAGMA legacy_alter_table={legacy}; PRAGMA foreign_keys=ON;"
        ))
        .and_then(|()| conn.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0)));
    #[cfg(test)]
    let restored = if FAIL_AT.with(|f| f.get()) == Some(6) {
        Ok(0)
    } else {
        restored
    };
    result?;
    match restored {
        Ok(1) => Ok(()),
        _ => Err("STORAGE_POLICY_FAILED".into()),
    }
}

fn rebuild(conn: &mut Connection) -> Result<(), String> {
    match rebuild_once(conn) {
        Ok(result) => result.map_err(Into::into),
        Err(error) => Err(code(&error).into()),
    }
}

fn rebuild_once(conn: &mut Connection) -> rusqlite::Result<Result<(), &'static str>> {
    // Step 2: one write transaction for the whole rebuild.
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if tx.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))? != 0
        || tx.query_row("PRAGMA legacy_alter_table", [], |r| r.get::<_, i64>(0))? != 1
    {
        return Ok(Err("STORAGE_POLICY_FAILED"));
    }
    // Only the exact v1 producer shapes are rebuilt.
    if table_sql(&tx, "ext_wallet_proposals")?.as_deref() != Some(PROPOSALS_V1)
        || table_sql(&tx, "ext_wallet_finalized")?.as_deref() != Some(FINALIZED_V1)
    {
        return Ok(Err("SCHEMA_MISMATCH"));
    }
    // Steps 3-4: neither table has indexes, triggers or views beyond its automatic indexes
    // (admission refuses any other object), so none need recreating. Rename both aside in
    // the main database; legacy renaming leaves every dependent's REFERENCES text as is.
    tx.execute_batch(
        "ALTER TABLE ext_wallet_finalized RENAME TO ext_upgrade_finalized;
         ALTER TABLE ext_wallet_proposals RENAME TO ext_upgrade_proposals;",
    )?;
    fault(&tx, 1)?;
    // Steps 5-6: the v2 shapes under their own names, so the stored SQL is the producer's.
    tx.execute_batch(PROPOSALS_V2)?;
    tx.execute_batch(FINALIZED_V2)?;
    fault(&tx, 2)?;
    // Step 7: ordinary rows, byte for byte, with their rowids, in rowid (scan) order.
    tx.execute_batch(
        "INSERT INTO ext_wallet_proposals(rowid,sequence,operation,account,plan,policy,revision,kind) SELECT rowid,sequence,operation,account,plan,policy,revision,0 FROM ext_upgrade_proposals;
         INSERT INTO ext_wallet_finalized(rowid,operation,step,artifact,txid,bytes,digest,source) SELECT rowid,operation,step,artifact,txid,bytes,digest,0 FROM ext_upgrade_finalized;",
    )?;
    fault(&tx, 3)?;
    let copied: bool = tx.query_row(
        "SELECT (SELECT count(*) FROM ext_upgrade_proposals)=(SELECT count(*) FROM ext_wallet_proposals) AND (SELECT count(*) FROM ext_upgrade_finalized)=(SELECT count(*) FROM ext_wallet_finalized)",
        [],
        |r| r.get(0),
    )?;
    // Step 8.
    tx.execute_batch("DROP TABLE ext_upgrade_finalized; DROP TABLE ext_upgrade_proposals;")?;
    tx.execute_batch(PQ_SQL)?;
    tx.execute_batch(PQ_IMMUTABLE_SQL)?;
    fault(&tx, 4)?;
    // Step 10: every reference, including the unchanged dependents, must still resolve.
    let violations: i64 =
        tx.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })?;
    if !copied || violations != 0 {
        // Existing rows that do not reference a stored operation: damaged storage.
        return Ok(Err("STORAGE_ERROR"));
    }
    fault(&tx, 5)?;
    // Step 11.
    tx.commit()?;
    Ok(Ok(()))
}

/// Creates a missing v1 table shape; [`upgrade`] then brings the tables to v2. New files thus
/// take the same path as existing ones. A v2 file never lacks them (admission requires the
/// complete v2 inventory), so this only runs on v1 or empty storage.
pub(super) fn create_v1(conn: &Connection, name: &str) -> Result<(), String> {
    let sql = match name {
        "ext_wallet_proposals" => PROPOSALS_V1,
        "ext_wallet_finalized" => FINALIZED_V1,
        _ => return Err("STORAGE_INIT_FAILED".into()),
    };
    if is_v2(conn).map_err(|_| "STORAGE_INIT_FAILED")? {
        return Err("SCHEMA_MISMATCH".into());
    }
    conn.execute_batch(sql)
        .map_err(|_| "STORAGE_INIT_FAILED".into())
}

/// Whether retained operations are bound to the stored network bytes in a way a preset
/// rebind would break (#459 I4): an operation that is neither abandoned nor observed mined in
/// every step. Its intent digest, review commitment and submission consent all cover the
/// stored parameters. Admitted operations keep them: the rebind records the document each
/// was reviewed under (`record_rebound`), so replay, review and consent stay as given and the
/// work is never extended under the successor (#482). Read-only; works on v1 and v2 storage.
pub(super) fn rebind_blocked(
    conn: &Connection,
    successor_nu8: Option<u32>,
) -> rusqlite::Result<bool> {
    let exists = |name: &str| -> rusqlite::Result<bool> { Ok(table_sql(conn, name)?.is_some()) };
    if !exists("ext_wallet_proposals")? {
        return Ok(false);
    }
    let abandoned = if exists("ext_wallet_abandoned")? {
        "NOT EXISTS(SELECT 1 FROM ext_wallet_abandoned a WHERE a.operation=p.operation)"
    } else {
        "1"
    };
    let mut statement = conn.prepare(&format!(
        "SELECT operation,plan FROM ext_wallet_proposals p WHERE {abandoned}"
    ))?;
    let mut rows = statement.query([])?;
    let journal = exists("ext_wallet_submission")? && exists("ext_wallet_finalized")?;
    while let Some(row) = rows.next()? {
        let operation: Vec<u8> = row.get(0)?;
        let Some(plan) = row.get::<_, Option<Vec<u8>>>(1)? else {
            return Ok(true); // A post-quantum operation.
        };
        use prost::Message;
        let Ok(plan) = zcash_client_backend::proto::proposal::Proposal::decode(&plan[..]) else {
            return Ok(true);
        };
        if !journal {
            return Ok(true);
        }
        let mined: i64 = conn.query_row(
            "SELECT count(*) FROM ext_wallet_finalized f JOIN ext_wallet_submission s ON s.operation=f.operation AND s.step=f.step WHERE f.operation=?1 AND json_valid(s.observation) AND json_extract(s.observation,'$.state')='mined'",
            [&operation],
            |r| r.get(0),
        )?;
        if plan.steps.is_empty() || mined == plan.steps.len() as i64 {
            if plan.steps.is_empty() {
                return Ok(true);
            }
            continue;
        }
        // Unresolved ordinary work is admitted unresolved when the successor can settle it
        // and the predecessor may not (#455 B2, first-release finding 1): no wallet syncs past
        // activation under the predecessor, so a dormant wallet's stale tip can never lapse it.
        // Nothing is rebuilt or re-signed; it resolves under the successor when mined, lapsed
        // by the successor's own chain (payment::lapsed) or then abandoned. Two shapes qualify:
        // - signed bytes with a nonzero expiry for every step, whatever the window: they read
        //   as signed, and submission refuses them at any height whose branch differs from
        //   the signed one (or past their expiry), so obsolete bytes never go out;
        // - unfinished retained work (a PCZT, partial bytes, attempts) targeting a height
        //   below activation: its branch is the same under both documents, it stays bound to
        //   the old bytes (`refuse_rebound`: never extended under the successor), and it
        //   lapses there.
        // Unused proposals stay refused (abandonable offline under the predecessor), as does
        // unfinished work targeting a height the successor makes NU8 (the confirmed
        // abandonment rule in payment.rs covers it under the predecessor).
        let Some(activation) = successor_nu8 else {
            return Ok(true);
        };
        let mut statement = conn.prepare(
            // Retained ordinary bytes in either table shape: v1 has no `source` column (every row
            // is ordinary), and a v2 engine-owned row has no bytes.
            "SELECT CASE WHEN length(bytes)<=4194304 THEN bytes END FROM ext_wallet_finalized WHERE operation=?1 AND bytes IS NOT NULL",
        )?;
        let expiries = statement
            .query_map([&operation], |r| r.get::<_, Option<Vec<u8>>>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        // A v5+ header: version, group, branch, lock time, then the expiry height.
        let expiring = expiries.iter().all(|bytes| {
            bytes
                .as_ref()
                .and_then(|b| b.get(16..20))
                .is_some_and(|h| h != [0; 4])
        });
        let signed = expiring && expiries.len() == plan.steps.len();
        let mut used = false;
        for table in [
            "ext_wallet_pczt",
            "ext_wallet_pczt_artifacts",
            "ext_wallet_attempts",
        ] {
            if exists(table)? {
                used |= conn.query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE operation=?1)"),
                    [&operation],
                    |r| r.get::<_, bool>(0),
                )?;
            }
        }
        let unfinished = used && expiring && plan.min_target_height < activation;
        if !signed && !unfinished {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The exact earlier document each operation was reviewed under, when a built-in preset
/// rebind (#455, #482) found it retained: every review, intent and consent of that operation
/// was bound to those bytes. Written once, in the rebind's open transaction, for every
/// operation then stored (an earlier record is kept); absent until a rebind with operations.
/// Its rows name only exact built-in predecessors of the bound document (schema validation).
pub(super) const REBOUND: &str = "ext_wallet_rebound";
pub(super) const REBOUND_SQL: &str = "CREATE TABLE ext_wallet_rebound(operation BLOB PRIMARY KEY NOT NULL CHECK(typeof(operation)='blob' AND length(operation)=32),parameters BLOB NOT NULL CHECK(typeof(parameters)='blob' AND length(parameters)>0 AND length(parameters)<=4096))";

/// Records `from` as the reviewed document of every stored operation that has none yet.
pub(super) fn record_rebound(conn: &Connection, from: &[u8]) -> rusqlite::Result<()> {
    if table_sql(conn, "ext_wallet_proposals")?.is_none() {
        return Ok(());
    }
    let any: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM ext_wallet_proposals)",
        [],
        |r| r.get(0),
    )?;
    if !any {
        return Ok(());
    }
    if table_sql(conn, REBOUND)?.is_none() {
        conn.execute_batch(REBOUND_SQL)?;
    }
    conn.execute(
        "INSERT OR IGNORE INTO ext_wallet_rebound(operation,parameters) SELECT operation,?1 FROM ext_wallet_proposals",
        [from],
    )?;
    Ok(())
}

/// The document `operation` was reviewed under, when it predates a rebind (else the bound one).
pub(super) fn reviewed_under(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    operation: &[u8],
) -> super::accounts::Result<Option<Vec<u8>>> {
    let exists: bool = ext.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
        [REBOUND],
        |r| r.get(0),
    )?;
    if !exists {
        return Ok(None);
    }
    Ok(ext
        .query_row(
            "SELECT CASE WHEN length(parameters)<=4096 THEN parameters END FROM ext_wallet_rebound WHERE operation=?1",
            [operation],
            |r| r.get::<_, Option<Vec<u8>>>(0),
        )
        .optional()?
        .map(|bytes| bytes.ok_or(super::accounts::Failure::from("STORAGE_ERROR")))
        .transpose()?)
}

/// [`reviewed_under`] parsed, with its bytes.
pub(super) fn reviewed_document(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    operation: &[u8],
) -> super::accounts::Result<Option<(Vec<u8>, crate::Document)>> {
    reviewed_under(ext, operation)?
        .map(|bytes| {
            crate::Document::parse(&bytes)
                .map(|document| (bytes, document))
                .map_err(|_| super::accounts::Failure::from("STORAGE_ERROR"))
        })
        .transpose()
}

/// Work reviewed under an earlier document is never extended under the bound one (#482): no
/// proposal is restored for signing, proving or export, and no PCZT is built, imported or
/// finalized, nor a transaction created, for it. Its retained signed bytes stay submittable
/// under the submission rules, and it otherwise resolves when mined or lapsed.
pub(super) fn refuse_rebound(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    operation: &[u8],
) -> super::accounts::Result<()> {
    if reviewed_under(ext, operation)?.is_some() {
        return Err("STALE_PROPOSAL".into());
    }
    Ok(())
}
