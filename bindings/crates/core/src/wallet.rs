//! Private storage lifecycle only; not H1 wallet_open or operation recovery.
use rusqlite::{Connection, OpenFlags};
use std::{cell::RefCell, rc::Rc};
use zcash_client_sqlite::{WalletDb, util::Clock, wallet::init::WalletMigrator};

#[doc(hidden)]
#[derive(Clone)]
pub struct HostClock;
impl Clock for HostClock {
    fn now(&self) -> std::time::SystemTime {
        crate::host::host().now()
    }
}

// WalletDb has no consuming close API. Its owned connection wrapper reports the
// real rusqlite close result on drop, retaining a failed connection until teardown.
#[derive(Default)]
struct CloseReceipt {
    failed: Option<Connection>,
    error: Option<String>,
    /// Voting readers may hold the file (set by [`reader_source`]): the next write access
    /// gives the owner's connection a busy timeout (#426).
    #[cfg(feature = "voting")]
    readers: bool,
}
#[doc(hidden)]
pub struct OwnedConnection {
    connection: Option<Connection>,
    receipt: Rc<RefCell<CloseReceipt>>,
}
impl std::borrow::Borrow<Connection> for OwnedConnection {
    fn borrow(&self) -> &Connection {
        let conn = self.connection.as_ref().expect("owned connection");
        #[cfg(feature = "voting")]
        await_readers(&self.receipt, conn);
        conn
    }
}
impl std::borrow::BorrowMut<Connection> for OwnedConnection {
    fn borrow_mut(&mut self) -> &mut Connection {
        let conn = self.connection.as_mut().expect("owned connection");
        #[cfg(feature = "voting")]
        await_readers(&self.receipt, conn);
        conn
    }
}
/// A voting reader holds a SHARED lock while it reads, on a connection of its own
/// (#426). In rollback-journal mode a commit needs every reader gone, so with no busy
/// timeout a sync batch committing during a delegation failed at once with
/// STORAGE_BUSY. Once readers exist, the owner's connection waits for them instead.
#[cfg(feature = "voting")]
fn await_readers(receipt: &RefCell<CloseReceipt>, conn: &Connection) {
    if let Ok(mut receipt) = receipt.try_borrow_mut()
        && std::mem::take(&mut receipt.readers)
    {
        let _ = conn.busy_timeout(READER_WAIT);
    }
}
/// How long the owner's commits wait for voting readers to finish a read (#426).
#[cfg(feature = "voting")]
const READER_WAIT: std::time::Duration = std::time::Duration::from_secs(5);
impl Drop for OwnedConnection {
    fn drop(&mut self) {
        if let Some(conn) = self.connection.take()
            && let Err((conn, _)) = conn.close()
        {
            let mut receipt = self.receipt.borrow_mut();
            receipt.error = Some("STORAGE_CLOSE_FAILED".into());
            receipt.failed = Some(conn);
        }
    }
}
type Wallet =
    WalletDb<OwnedConnection, super::Document, HostClock, rand_core::UnwrapErr<getrandom::SysRng>>;
/// The open wallet's database, lent to the voting front-end by [`with_wallet`].
#[cfg(feature = "voting")]
pub type WalletDatabase = Wallet;
/// Lends the open wallet `generation` to `f` on the owner thread, so the voting
/// front-end runs `zcash_voting`'s wallet-side steps (note selection, snapshot
/// witnesses, delegation preparation) on the database the engine already owns
/// instead of opening it again. `f` must not call back into the wallet API.
#[cfg(feature = "voting")]
pub fn with_wallet<T>(
    generation: u32,
    f: impl FnOnce(&mut WalletDatabase) -> T,
) -> Result<T, String> {
    DOMAIN.with(|domain| {
        let mut domain = domain.borrow_mut();
        let active = domain
            .active
            .iter_mut()
            .find(|a| a.generation == generation)
            .ok_or("STALE_HANDLE")?;
        Ok(f(&mut active.wallet))
    })
}
/// A read-only handle on an open wallet's database, owned and `Send`, for the
/// voting pipeline's reads on its proving thread.
#[cfg(feature = "voting")]
pub type WalletReader = WalletDb<ReaderConnection, ReaderParams, ReaderClock, ReaderRng>;
#[cfg(feature = "voting")]
pub type ReaderConnection = Connection;
#[cfg(feature = "voting")]
pub type ReaderParams = super::Document;
#[cfg(feature = "voting")]
pub type ReaderClock = HostClock;
#[cfg(feature = "voting")]
pub type ReaderRng = rand_core::UnwrapErr<getrandom::SysRng>;
/// Where to open [`WalletReader`]s for an open wallet. Captured on the owner
/// thread by [`reader_source`]; opening works from any thread, through the
/// host, so readers use the wallet's VFS and encryption keys while the owner
/// keeps its lease.
#[cfg(feature = "voting")]
#[derive(Clone)]
pub struct ReaderSource {
    path: String,
    params: super::Document,
}
#[cfg(feature = "voting")]
impl ReaderSource {
    pub fn open(&self) -> Result<WalletReader, String> {
        Ok(WalletDb::from_connection(
            self.connection()?,
            self.params.clone(),
            HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        ))
    }
    /// The read-only connection [`ReaderSource::open`] reads through. Temporary files
    /// bypass an encrypted wallet's VFS, so it keeps sorts and temp b-trees in memory,
    /// as the owner's connection does (#427).
    pub fn connection(&self) -> Result<Connection, String> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = crate::host::host()
            .open(&self.path, flags)
            .map_err(|_| "STORAGE_OPEN_FAILED")?;
        conn.execute_batch("PRAGMA temp_store=MEMORY;")
            .map_err(|_| "STORAGE_POLICY_FAILED")?;
        Ok(conn)
    }
}
/// The [`ReaderSource`] for the open wallet `generation`. Memory wallets have
/// no file to read from and are refused.
#[cfg(feature = "voting")]
pub fn reader_source(generation: u32) -> Result<ReaderSource, String> {
    DOMAIN.with(|domain| {
        let domain = domain.try_borrow().map_err(|_| "STORAGE_BUSY")?;
        let active = domain
            .active
            .iter()
            .find(|a| a.generation == generation)
            .ok_or("STALE_HANDLE")?;
        if active.path == ":memory:" {
            return Err("METHOD_NOT_SUPPORTED".into());
        }
        active
            .receipt
            .try_borrow_mut()
            .map_err(|_| "STORAGE_BUSY")?
            .readers = true;
        Ok(ReaderSource {
            path: active.path.clone(),
            params: active.wallet.params().clone(),
        })
    })
}
struct Active {
    transparent_checks: std::collections::BTreeSet<String>,
    scan_plan: Option<(String, serde_json::Value)>,
    wallet: Wallet,
    bytes: Vec<u8>,
    generation: u32,
    receipt: Rc<RefCell<CloseReceipt>>,
    #[cfg(feature = "voting")]
    path: String,
}
#[derive(Default)]
struct Domain {
    active: Vec<Active>,
    generation: u32,
    failed: Option<Rc<RefCell<CloseReceipt>>>,
}
// One serialized native owner; bounded databases share its existing memory ceiling.
thread_local! { static DOMAIN: RefCell<Domain> = RefCell::new(Domain::default()); }

fn with_bonsai_wallet<T>(
    generation: u32,
    f: impl FnOnce(&mut Wallet) -> accounts::Result<T>,
) -> accounts::Result<T> {
    with_active(generation, |active| f(&mut active.wallet))
}

/// The open wallet of `generation`, with its parameters (#459: one lookup for every caller).
fn with_active<T>(
    generation: u32,
    f: impl FnOnce(&mut Active) -> accounts::Result<T>,
) -> accounts::Result<T> {
    DOMAIN.with(|domain| {
        let mut domain = domain.try_borrow_mut().map_err(|_| "STORAGE_BUSY")?;
        if domain.failed.is_some() {
            return Err("DOMAIN_INVALID".into());
        }
        let active = domain
            .active
            .iter_mut()
            .find(|a| a.generation == generation)
            .ok_or("STALE_HANDLE")?;
        f(active)
    })
}

mod operations;
mod revision;
mod schema;

fn validate_schema(conn: &Connection, bytes: &[u8], genesis: &[u8]) -> Result<bool, String> {
    match schema::validate(conn, bytes, genesis) {
        // A damaged file also fails validation, but migrating cannot help it: report it as
        // storage damage so the app restores or rebuilds instead (#97). Only failures pay
        // for the integrity check.
        Err(code) if code == "SCHEMA_MISMATCH" && damaged(conn) => Err("STORAGE_ERROR".into()),
        result => result,
    }
}

/// Whether SQLite cannot read the file as an intact database: not a database at all, or
/// a failed `quick_check` (truncated or corrupt pages).
fn damaged(conn: &Connection) -> bool {
    let Ok(mut statement) = conn.prepare("PRAGMA quick_check") else {
        return true;
    };
    let Ok(rows) = statement.query_map([], |r| r.get::<_, String>(0)) else {
        return true;
    };
    let rows: Result<Vec<String>, _> = rows.collect();
    !matches!(rows.as_deref(), Ok([ok]) if ok == "ok")
}

/// Whether `schema` would rebind the stored preset marker to `bytes`. Rolled back.
fn rebinds(conn: &mut Connection, bytes: &[u8], genesis: &[u8]) -> Result<bool, String> {
    let tx = conn.transaction().map_err(|_| "STORAGE_BUSY")?;
    schema::rebind_preset(&tx, bytes, genesis)
}

fn bind_network(conn: &mut Connection, bytes: &[u8], genesis: &[u8]) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| "STORAGE_BUSY")?;
    // Explicit built-in preset rebind (see schema::rebind_preset); rolled back with `tx`
    // when validation below fails.
    schema::rebind_preset(&tx, bytes, genesis)?;
    if !validate_schema(&tx, bytes, genesis)? {
        // Independent host bootstrap migration, committed before backend migrations:
        // an interrupted empty-wallet migration remains bound to the same network.
        tx.execute_batch("CREATE TABLE ext_wallet_storage(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, parameters BLOB NOT NULL, genesis BLOB NOT NULL CHECK(length(genesis)=32));").map_err(|_| "STORAGE_INIT_FAILED")?;
        tx.execute(
            "INSERT INTO ext_wallet_storage VALUES(1,1,?1,?2)",
            rusqlite::params![bytes, genesis],
        )
        .map_err(|_| "STORAGE_INIT_FAILED")?;
    }
    tx.commit().map_err(|_| "STORAGE_INIT_FAILED".into())
}

/// Takes the file's exclusive lock and keeps it until [`release`], once the extension tables
/// exist, so initialization runs alone (#411). Its steps are separate transactions, several of them check-then-create:
/// a second connection initializing the same file between them failed with
/// STORAGE_INIT_FAILED, MIGRATION_REQUIRED or a misreported schema. Now it waits briefly
/// for the holder and otherwise reports STORAGE_BUSY, the code for a wallet in use. Apps
/// never reach this, since their hosts lease a wallet directory to one owner first; the
/// core API and its tests do. Any failure but contention is left to validation, which
/// reports damaged files (#97).
fn claim(conn: &Connection) -> Result<(), String> {
    conn.busy_timeout(CLAIM_WAIT)
        .map_err(|_| "STORAGE_INIT_FAILED")?;
    // Exclusive mode is set only once the lock is held. Set first, it would also keep the
    // shared lock a waiting claimant takes, and waiting claimants would block each other.
    let claimed = conn.execute_batch("BEGIN EXCLUSIVE; PRAGMA locking_mode=EXCLUSIVE; COMMIT;");
    // Wallet calls report contention at once; only the claim waits.
    conn.busy_timeout(std::time::Duration::ZERO)
        .map_err(|_| "STORAGE_INIT_FAILED")?;
    match claimed {
        Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => {
            Err("STORAGE_BUSY".into())
        }
        Err(_) if !conn.is_autocommit() => {
            conn.execute_batch("ROLLBACK")
                .map_err(|_| "STORAGE_INIT_FAILED")?;
            Ok(())
        }
        _ => Ok(()),
    }
}

/// How long [`claim`] waits for another initializer of the same file to finish.
const CLAIM_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Returns the file to normal locking: SQLite drops the exclusive lock at the next access.
fn release(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("PRAGMA locking_mode=NORMAL")
        .and_then(|()| {
            conn.query_row("SELECT count(*) FROM sqlite_schema", [], |r| {
                r.get::<_, i64>(0)
            })
        })
        .map(|_| ())
        .map_err(|_| "STORAGE_INIT_FAILED".into())
}

/// The connection's storage policy: rollback journal, full sync, then the host's own.
fn policy(conn: &Connection, memory: bool) -> Result<(), String> {
    conn.execute_batch(if memory { "PRAGMA journal_mode=MEMORY; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON;" } else { "PRAGMA journal_mode=TRUNCATE; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON;" }).map_err(|_| "STORAGE_POLICY_FAILED")?;
    let journal: String = conn
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .map_err(|_| "STORAGE_POLICY_FAILED")?;
    let synchronous: u32 = conn
        .query_row("PRAGMA synchronous", [], |r| r.get(0))
        .map_err(|_| "STORAGE_POLICY_FAILED")?;
    let temp: u32 = conn
        .query_row("PRAGMA temp_store", [], |r| r.get(0))
        .map_err(|_| "STORAGE_POLICY_FAILED")?;
    if journal != if memory { "memory" } else { "truncate" } || synchronous != 2 || temp != 2 {
        return Err("STORAGE_POLICY_FAILED".into());
    }
    crate::host::host()
        .configure(conn, memory)
        .map_err(|_| "STORAGE_POLICY_FAILED")?;
    rusqlite::vtab::array::load_module(conn).map_err(|_| "STORAGE_INIT_FAILED".into())
}

/// Creates, migrates or checks the wallet schema and extension tables.
fn schema(
    conn: &mut Connection,
    document: &super::Document,
    bytes: &[u8],
    genesis: &[u8],
    epoch: &[u8; 16],
) -> Result<(), String> {
    bind_network(conn, bytes, genesis)?;
    // The backend's metadata initializer uses expect. Establish it via a
    // fallible operation first, so ordinary setup I/O errors are returned.
    conn.execute_batch("CREATE TABLE IF NOT EXISTS schemer_migrations(id blob PRIMARY KEY)")
        .map_err(|_| "STORAGE_INIT_FAILED")?;
    {
        let mut migrating = WalletDb::from_connection(
            &mut *conn,
            document.clone(),
            HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        );
        WalletMigrator::new()
            .init_or_migrate(&mut migrating)
            .map_err(|_| "MIGRATION_REQUIRED")?;
    }
    // Bounded real schema read; never enumerate the wallet's accounts.
    accounts::initialize(conn)?;
    conn.query_row("SELECT EXISTS(SELECT 1 FROM accounts LIMIT 1)", [], |r| {
        r.get::<_, bool>(0)
    })
    .map_err(|_| "SCHEMA_MISMATCH")?;
    revision::initialize(conn, epoch)?;
    creation::initialize(conn)?;
    proposal::initialize(conn)?;
    pczt_build::initialize(conn)?;
    pczt_import::initialize(conn)?;
    pczt_finalize::initialize(conn)?;
    payment::initialize(conn)?;
    // One-way v1 -> v2 operation storage (#459), before the wallet is exposed.
    operations::upgrade(conn)
}

fn initialize(path: &str, format: &str, bytes: &[u8], genesis: &[u8]) -> Result<u32, String> {
    if genesis.len() != 32 {
        return Err("INVALID_ARGUMENT".into());
    }
    let document = super::Document::parse_format(format, bytes).map_err(|_| "INVALID_ARGUMENT")?;
    let mut epoch = [0; 16];
    getrandom::fill(&mut epoch).map_err(|_| "ENTROPY_UNAVAILABLE")?;
    DOMAIN.with(|domain| {
        let mut domain = domain.try_borrow_mut().map_err(|_| "STORAGE_BUSY")?;
        if domain.failed.is_some() {
            return Err("DOMAIN_INVALID".into());
        }
        if domain.active.len() >= 32 {
            return Err("RESOURCE_LIMIT".into());
        }
        domain.active.try_reserve(1).map_err(|_| "RESOURCE_LIMIT")?;
        let generation = domain.generation.checked_add(1).ok_or("DOMAIN_EXHAUSTED")?;
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = crate::host::host()
            .open(path, flags)
            .map_err(|_| "STORAGE_OPEN_FAILED")?;
        let receipt = Rc::new(RefCell::new(CloseReceipt::default()));
        let mut owned = OwnedConnection {
            connection: Some(conn),
            receipt: receipt.clone(),
        };
        let prepared = (|| -> Result<(), String> {
            let conn = std::borrow::BorrowMut::<Connection>::borrow_mut(&mut owned);
            let memory = path == ":memory:";
            if !memory {
                claim(conn)?;
            }
            // A stored older built-in preset fails this check until `schema` rebinds it
            // (see schema::rebind_preset); a dry run here keeps it an existing wallet.
            let existing = match validate_schema(conn, bytes, genesis) {
                Err(code) if code == "NETWORK_MISMATCH" && rebinds(conn, bytes, genesis)? => true,
                result => result?,
            };
            policy(conn, memory)?;
            if !memory && !existing {
                // A new wallet file. Its setup is about a hundred transactions (one per
                // migration), each a synced commit, which took seconds on a phone (#430).
                // Build the schema in memory instead and write it with one transaction: an
                // interruption leaves the file empty, and the next open starts again.
                let mut scratch = crate::host::host()
                    .open(":memory:", flags)
                    .map_err(|_| "STORAGE_INIT_FAILED")?;
                policy(&scratch, true)?;
                schema(&mut scratch, &document, bytes, genesis, &epoch)?;
                rusqlite::backup::Backup::new(&scratch, conn)
                    .and_then(|backup| backup.step(-1))
                    .map_err(|_| "STORAGE_INIT_FAILED")
                    .and_then(|step| match step {
                        rusqlite::backup::StepResult::Done => Ok(()),
                        _ => Err("STORAGE_INIT_FAILED"),
                    })?;
            }
            // Checks the copied schema (writing only the owner's revision epoch), or creates
            // and migrates it in place for memory storage and older files.
            schema(conn, &document, bytes, genesis, &epoch)?;
            if !memory {
                release(conn)?;
            }
            Ok(())
        })();
        if let Err(error) = prepared {
            drop(owned);
            if receipt.borrow().error.is_some() {
                domain.failed = Some(receipt);
                return Err("STORAGE_CLOSE_FAILED".into());
            }
            return Err(error);
        }
        // This runtime uses the application's configured public lightwallet transport.
        let wallet = WalletDb::from_connection(
            owned,
            document,
            HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        )
        .with_handle_modes(zcash_client_sqlite::WalletHandleModes {
            status: zcash_client_backend::data_api::status::TransactionStatusMode::Public,
            transparent_ledger:
                zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
            enhancement: zcash_client_backend::data_api::enhance_pir::EnhancementMode::Standard,
        });
        // Version 1 databases predate the view-only policy and may hold witness marks for
        // view-only notes. Remove them atomically with the version bump before exposure.
        let mut wallet = wallet;
        let migrated = wallet.transactionally_with_extension(|db, ext| -> accounts::Result<()> {
            let version: u32 = ext.query_row(
                "SELECT version FROM ext_viewing_version WHERE id=1",
                [],
                |r| r.get(0),
            )?;
            if version == 1 {
                view_only::drop_marks(db, ext)?;
                ext.execute("UPDATE ext_viewing_version SET version=2 WHERE id=1", [])?;
            }
            Ok(())
        });
        if let Err(failure) = migrated {
            drop(wallet);
            if receipt.borrow().error.is_some() {
                domain.failed = Some(receipt);
                return Err("STORAGE_CLOSE_FAILED".into());
            }
            // This step runs after the claim is released, as one transaction: another
            // initializer of the file can only make it busy (#411).
            return Err(if failure.0 == "STORAGE_BUSY" {
                failure.0
            } else {
                "VIEWING_SCHEMA_REQUIRED".into()
            });
        }
        // Associate every engine PQ payment the journal does not know with an operation
        // before the wallet is exposed (#459). Resumable: an interrupted pass continues on
        // the next open.
        if let Err(failure) = pq_operation::backfill(&mut wallet) {
            drop(wallet);
            if receipt.borrow().error.is_some() {
                domain.failed = Some(receipt);
                return Err("STORAGE_CLOSE_FAILED".into());
            }
            return Err(failure.0);
        }
        domain.generation = generation;
        domain.active.push(Active {
            transparent_checks: Default::default(),
            scan_plan: None,
            wallet,
            bytes: bytes.to_vec(),
            generation,
            receipt,
            #[cfg(feature = "voting")]
            path: path.to_string(),
        });
        Ok(generation)
    })
}

/// Open or create the wallet database at `path` through the installed host.
pub fn storage_initialize_path(
    path: &str,
    format: &str,
    bytes: &[u8],
    genesis: &[u8],
) -> Result<u32, String> {
    initialize(path, format, bytes, genesis)
}

/// Open an in-memory wallet database through the installed host.
pub fn storage_initialize_memory(
    format: &str,
    bytes: &[u8],
    genesis: &[u8],
) -> Result<u32, String> {
    initialize(":memory:", format, bytes, genesis)
}

/// Retained name for existing native tests.
pub fn initialize_path(
    path: &str,
    format: &str,
    bytes: &[u8],
    genesis: &[u8],
) -> Result<u32, String> {
    storage_initialize_path(path, format, bytes, genesis)
}

pub fn storage_binding(generation: u32) -> Result<Vec<u8>, String> {
    DOMAIN.with(|domain| {
        let domain = domain.try_borrow().map_err(|_| "STORAGE_BUSY")?;
        if domain.failed.is_some() {
            return Err("DOMAIN_INVALID".into());
        }
        let active = domain
            .active
            .iter()
            .find(|a| a.generation == generation)
            .ok_or("STALE_HANDLE")?;
        Ok(active.bytes.clone())
    })
}

pub fn storage_close(generation: u32) -> Result<(), String> {
    DOMAIN.with(|domain| {
        let mut domain = domain.try_borrow_mut().map_err(|_| "STORAGE_BUSY")?;
        let index = domain
            .active
            .iter()
            .position(|a| a.generation == generation)
            .ok_or("STALE_HANDLE")?;
        let active = domain.active.remove(index);
        signer::detach_wallet(generation);
        #[cfg(feature = "wallet-pir")]
        pir::forget(generation);
        drop(active.wallet);
        let error = active.receipt.borrow().error.clone();
        if let Some(error) = error {
            domain.failed = Some(active.receipt);
            return Err(error);
        }
        Ok(())
    })
}

#[cfg(test)]
#[path = "../../../tests/wallet-schema/prefix.rs"]
mod schema_prefix;

mod account_lifecycle;
mod accounts;
pub mod signer;

mod creation;
mod enhancement;
mod fused_send;
mod payment;
mod pczt_build;
mod pczt_finalize;
mod pczt_import;
mod pczt_prove;
mod pq_address;
#[cfg_attr(not(test), allow(dead_code))]
mod pq_send;
pub use pq_address::pq_address_call;
mod pq_history;
pub use pq_history::pq_history_call;
mod pq_operation;
mod pq_send_call;
pub use pq_operation::{pq_operation_call, pq_operation_sign, pq_operation_sign_bonsai};
pub use pq_send_call::{pq_send_call, pq_send_sign};
#[cfg(feature = "wallet-pir")]
mod pir;
#[cfg(feature = "wallet-pir")]
pub mod pir_bridge;
#[cfg(all(
    feature = "wallet-pir",
    not(all(target_arch = "wasm32", target_os = "unknown"))
))]
mod pir_enhance;
#[cfg(feature = "wallet-pir")]
mod pir_receiver;
#[cfg(feature = "wallet-pir")]
pub use pir::pir_call;
mod proposal;
mod scan;
mod sync;
mod view_only;

mod query;

mod inventory;

// Exported surface (see crate::api); child modules stay private.
pub use account_lifecycle::account_lifecycle_call;
pub use accounts::{views_call, views_mnemonic_call, views_seed_call};
pub use enhancement::enhancement_call;
pub use fused_send::fused_send_call;
pub use payment::payment_call;
pub use pczt_build::{pczt_build_call, pczt_import_call};
pub use pczt_finalize::{finalized_get, pczt_finalize_call};
pub use pczt_prove::pczt_prove_call;
pub use proposal::proposal_call;
pub use query::query_call;
pub use scan::scan_call;
pub use signer::{
    signer_authorize, signer_bind, signer_capabilities, signer_create_account, signer_describe,
    signer_release, signer_unbind,
};
pub use sync::sync_call;

// #453: every Bonsai entry point refuses a failed domain before touching any wallet, and a
// missing generation is STALE_HANDLE, not a failure of the domain.
#[cfg(test)]
mod bonsai_domain {
    use super::*;

    fn calls() -> Vec<(&'static str, std::result::Result<String, String>)> {
        let account = r#"{"accountId":"00000000-0000-4000-8000-000000000000"}"#;
        let payment = r#"{"paymentId":"00000000-0000-4000-8000-000000000000"}"#;
        let sign = r#"{"paymentId":"00000000-0000-4000-8000-000000000000","funding":[]}"#;
        let words = b"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about".to_vec();
        vec![
            (
                "address",
                pq_address_call(7, account, words.clone(), vec![]),
            ),
            ("read", pq_history_call(7, "read", account)),
            ("sync", pq_history_call(7, "sync", account)),
            ("cancel", pq_send_call(7, "cancel", payment)),
            ("broadcast", pq_send_call(7, "broadcast", payment)),
            ("sign", pq_send_sign(7, sign, words, vec![])),
        ]
    }

    #[test]
    fn bonsai_calls_refuse_a_failed_domain_and_stale_handles() {
        for (name, result) in calls() {
            assert_eq!(result.unwrap_err(), "STALE_HANDLE", "{name}");
        }
        DOMAIN
            .with(|d| d.borrow_mut().failed = Some(Rc::new(RefCell::new(CloseReceipt::default()))));
        let failed = calls();
        DOMAIN.with(|d| d.borrow_mut().failed = None);
        for (name, result) in failed {
            assert_eq!(result.unwrap_err(), "DOMAIN_INVALID", "{name}");
        }
    }
}
