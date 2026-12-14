//! Operation storage v1 -> v2 upgrade under the WASM SQLite heap (#459 B1). The browser
//! and Node WASM builds give SQLite one fixed 16 MiB pool (`wallet-host/adapter.c`
//! POOL_BYTES). This binary sets the same hard heap limit process-wide, so it runs as its
//! own test binary, and upgrades a history several times larger than that heap.
use zcashjs_bindings_core::{host, wallet};

struct Plain;
impl host::Host for Plain {
    fn now(&self) -> std::time::SystemTime {
        std::time::SystemTime::now()
    }
    fn open(
        &self,
        path: &str,
        flags: rusqlite::OpenFlags,
    ) -> rusqlite::Result<rusqlite::Connection> {
        rusqlite::Connection::open_with_flags(path, flags)
    }
}
static HOST: Plain = Plain;

const PARAMS: &[u8] = br#"{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}"#;
const V1: &str = include_str!("fixtures/operations-v1.sql");
const POOL_BYTES: i64 = 16 * 1024 * 1024;
const OPERATIONS: i64 = 20_000;

#[test]
fn operations_upgrade_fits_the_wasm_sqlite_heap() {
    host::install(&HOST).unwrap();
    let root = std::env::var("WALLET_TEST_ROOT").expect("fresh owned scratch required");
    let path = format!("{root}/operations-heap-{}.db", std::process::id());
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(V1).unwrap();
    // Ordinary history: every operation retains the fixture's plan and finalized bytes.
    conn.execute_batch(&format!(
        "PRAGMA foreign_keys=OFF; BEGIN;
         WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<{last})
         INSERT INTO ext_wallet_proposals SELECT n.i,randomblob(32),p.account,p.plan,p.policy,p.revision FROM n,ext_wallet_proposals p WHERE p.sequence=1;
         INSERT INTO ext_wallet_finalized SELECT p.operation,0,f.artifact,f.txid,f.bytes,f.digest FROM ext_wallet_proposals p,ext_wallet_finalized f WHERE p.sequence>1;
         COMMIT;",
        last = OPERATIONS + 1
    ))
    .unwrap();
    let history: i64 = conn
        .query_row(
            "SELECT (SELECT sum(length(plan)) FROM ext_wallet_proposals)+(SELECT sum(length(bytes)) FROM ext_wallet_finalized)",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(
        history > 2 * POOL_BYTES,
        "history of {history} bytes exceeds the heap"
    );
    drop(conn);

    let previous = unsafe { rusqlite::ffi::sqlite3_hard_heap_limit64(POOL_BYTES) };
    let opened = wallet::initialize_path(&path, "zcash-js-network/1", PARAMS, &[3; 32]);
    let generation = opened.expect("the upgrade fits the WASM SQLite heap");
    wallet::storage_close(generation).unwrap();
    unsafe { rusqlite::ffi::sqlite3_hard_heap_limit64(previous) };

    let conn = rusqlite::Connection::open(&path).unwrap();
    let (operations, finalized, ordinary): (i64, i64, bool) = conn
        .query_row(
            "SELECT (SELECT count(*) FROM ext_wallet_proposals),(SELECT count(*) FROM ext_wallet_finalized),(SELECT min(kind)=0 AND max(kind)=0 FROM ext_wallet_proposals) AND (SELECT min(source)=0 AND max(source)=0 FROM ext_wallet_finalized)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        (operations, finalized, ordinary),
        (OPERATIONS + 1, OPERATIONS + 1, true)
    );
    let violations: i64 = conn
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(violations, 0);
}
