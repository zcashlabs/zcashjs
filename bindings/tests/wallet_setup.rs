//! Wallet setup's synced commits (#430). A custom host counts the commits on each file
//! connection, so this runs as its own test binary: the host is process-wide.
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use zcashjs_bindings_core::{host, wallet};

fn commits() -> &'static Mutex<HashMap<String, usize>> {
    static COMMITS: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();
    COMMITS.get_or_init(Default::default)
}

struct Counting;
impl host::Host for Counting {
    fn now(&self) -> std::time::SystemTime {
        std::time::SystemTime::now()
    }
    fn open(
        &self,
        path: &str,
        flags: rusqlite::OpenFlags,
    ) -> rusqlite::Result<rusqlite::Connection> {
        let conn = rusqlite::Connection::open_with_flags(path, flags)?;
        if path != ":memory:" {
            let path = path.to_owned();
            conn.commit_hook(Some(move || {
                *commits().lock().unwrap().entry(path.clone()).or_default() += 1;
                false
            }));
        }
        Ok(conn)
    }
}
static HOST: Counting = Counting;

fn document() -> Vec<u8> {
    br#"{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}"#.to_vec()
}

fn fresh_path() -> String {
    let root = std::env::var("WALLET_TEST_ROOT").expect("fresh owned scratch required");
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = format!("{root}/setup-{}-{stamp}.db", std::process::id());
    assert!(!std::path::Path::new(&path).exists());
    path
}

fn open(path: &str) -> usize {
    let before = commits().lock().unwrap().get(path).copied().unwrap_or(0);
    let generation =
        wallet::initialize_path(path, "zcash-js-network/1", &document(), &[3; 32]).unwrap();
    wallet::storage_close(generation).unwrap();
    commits().lock().unwrap().get(path).copied().unwrap_or(0) - before
}

// A new wallet file was set up with one transaction per migration and extension step,
// about a hundred synced commits that took seconds on a phone. Its schema is now built in
// memory and written at once; reopening only checks it. The bound counts every write
// transaction SQLite commits, including ones that change nothing.
#[test]
fn a_new_wallet_file_is_written_in_a_few_transactions() {
    host::install(&HOST).unwrap();
    let path = fresh_path();
    let created = open(&path);
    let reopened = open(&path);
    eprintln!("#430 commits: created={created} reopened={reopened}");
    assert!(created <= 8, "created with {created} commits");
    assert!(reopened <= 8, "reopened with {reopened} commits");
    // The copy is a whole wallet that a plain connection reads, extension tables included.
    let conn = rusqlite::Connection::open(&path).unwrap();
    let accounts: i64 = conn
        .query_row("SELECT count(*) FROM accounts", [], |r| r.get(0))
        .unwrap();
    let revisions: i64 = conn
        .query_row("SELECT count(*) FROM ext_wallet_revision", [], |r| r.get(0))
        .unwrap();
    assert_eq!((accounts, revisions), (0, 1));
}
