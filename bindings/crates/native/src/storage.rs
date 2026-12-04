//! Native wallet storage: a directory holding `wallet.db`, `wallet.db-journal` and
//! `owner.lock`, the same layout as the Node filesystem host.
//!
//! - Ownership: an exclusive non-blocking `flock` on `owner.lock`, held while open.
//!   A second open from any process or runtime fails with STORAGE_BUSY, unless the
//!   holder is a destroyed runtime still closing (see `lock`).
//! - Encryption (optional 32-byte key): the `zakura-enc` SQLite VFS, byte-compatible
//!   with zcash.js `encrypted-storage.ts`, so encrypted wallets move between Node and
//!   mobile. Wrong keys and plaintext/encrypted mismatches fail before SQLite reads.
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use zcashjs_bindings_core::{api, host::Host};

pub const KEY_MISMATCH: &str = "STORAGE_KEY_MISMATCH";
/// An existing storage directory that is a symlink, another user's, or open to group or
/// world access (a STORAGE_ERROR detail). Unix only: WASI has no owner or mode bits.
#[cfg(unix)]
pub const DIRECTORY_UNSAFE: &str = "STORAGE_DIRECTORY_UNSAFE";

struct NativeHost;
impl Host for NativeHost {
    fn now(&self) -> std::time::SystemTime {
        std::time::SystemTime::now()
    }
    fn open(
        &self,
        path: &str,
        flags: rusqlite::OpenFlags,
    ) -> rusqlite::Result<rusqlite::Connection> {
        if crate::vfs::encrypted(Path::new(path)) {
            rusqlite::Connection::open_with_flags_and_vfs(path, flags, crate::vfs::NAME)
        } else {
            rusqlite::Connection::open_with_flags(path, flags)
        }
    }
    fn configure(&self, conn: &rusqlite::Connection, memory: bool) -> Result<(), ()> {
        // Apple platforms need F_FULLFSYNC for durable commits (SQLite's own guidance).
        if !memory && cfg!(target_vendor = "apple") {
            conn.execute_batch("PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON;")
                .map_err(|_| ())?;
        }
        // SQLite leaves a deleted row's bytes in the freed page (#350). In a plaintext
        // database they stay readable on disk: overwrite freed content with zeros. An
        // encrypted database (`vfs`) stores every page, freed ones too, sealed under the
        // wallet's key, so there they are ciphertext and the extra writes buy nothing.
        if !memory
            && !conn
                .path()
                .is_some_and(|path| crate::vfs::encrypted(Path::new(path)))
        {
            conn.execute_batch("PRAGMA secure_delete=ON;")
                .map_err(|_| ())?;
        }
        Ok(())
    }
}
/// Every voting connection keeps SQLite's temporary data (temp tables, large sorts,
/// statement journals) in memory, as the wallet's does (#427): temporary files bypass
/// the encryption VFS, so an encrypted voting database would otherwise spill plaintext
/// pages to disk. A plaintext one also gets `secure_delete`, as `NativeHost::configure`
/// sets it for a plaintext wallet (#350).
#[cfg(feature = "voting")]
pub fn configure_voting(
    database: &VotingDatabase,
    conn: &rusqlite::Connection,
) -> Result<(), String> {
    conn.execute_batch("PRAGMA temp_store=MEMORY;")
        .map_err(|_| "STORAGE_ERROR")?;
    let temp: u32 = conn
        .query_row("PRAGMA temp_store", [], |r| r.get(0))
        .map_err(|_| "STORAGE_ERROR")?;
    if temp != 2 {
        return Err("STORAGE_ERROR".into());
    }
    if !database.encrypted {
        conn.execute_batch("PRAGMA secure_delete=ON;")
            .map_err(|_| "STORAGE_ERROR")?;
    }
    Ok(())
}
#[cfg(all(test, feature = "voting", unix))]
mod configure_voting_tests {
    use zcashjs_bindings_voting::session;

    const PARAMS: &str = r#"{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}"#;

    /// How many deleted-but-open regular files of this process (SQLite's temporary
    /// files) hold `canary`.
    fn plaintext_temp_files(canary: &[u8]) -> usize {
        let mut found = 0;
        for fd in 0..4096 {
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            if unsafe { libc::fstat(fd, &mut st) } != 0
                || st.st_mode & libc::S_IFMT != libc::S_IFREG
                || st.st_nlink != 0
            {
                continue;
            }
            let mut bytes = vec![0u8; st.st_size as usize];
            let read = unsafe { libc::pread(fd, bytes.as_mut_ptr().cast(), bytes.len(), 0) };
            if read > 0
                && bytes[..read as usize]
                    .windows(canary.len())
                    .any(|w| w == canary)
            {
                found += 1;
            }
        }
        found
    }

    /// #427: a keyed voting connection keeps its temporary data in memory, so a temp
    /// b-tree too big for the cache never reaches a plaintext temporary file.
    #[test]
    fn an_encrypted_voting_database_never_spills_plaintext_temp_files() {
        let root = std::env::temp_dir().join(format!("zakura-voting-temp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let wallet = root.join("wallet");
        let generation = super::open(
            wallet.to_str().unwrap(),
            "zcash-js-network/1",
            PARAMS.as_bytes(),
            &[3; 32],
            Some(vec![7; 32]),
        )
        .unwrap();
        let target = super::voting_database(Some(generation), "").unwrap();
        assert!(target.encrypted);
        let handle = session::open(&target.open_as, "wallet-1").unwrap();
        super::voting_sealed(&target).unwrap();
        let database = session::database(handle).unwrap();
        {
            let conn = database.conn();
            super::configure_voting(&target, &conn).unwrap();
            let temp: u32 = conn
                .query_row("PRAGMA temp_store", [], |r| r.get(0))
                .unwrap();
            assert_eq!(temp, 2, "temp_store=MEMORY");
            // About 8 MB of temporary rows: far over the temp database's page cache.
            let canary = "zakura-voting-temp-store-canary";
            conn.execute_batch("CREATE TEMP TABLE spill(x TEXT);")
                .unwrap();
            conn.execute(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) \
                 INSERT INTO temp.spill SELECT ?1 || hex(randomblob(2000)) FROM n",
                [canary],
            )
            .unwrap();
            let sorted: i64 = conn
                .query_row(
                    "SELECT count(*) FROM (SELECT x FROM temp.spill ORDER BY x DESC)",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(sorted, 2000);
            assert_eq!(
                plaintext_temp_files(canary.as_bytes()),
                0,
                "plaintext temp file"
            );
            conn.execute_batch("DROP TABLE temp.spill;").unwrap();
        }
        drop(database);
        session::close(handle).unwrap();
        super::close(generation).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }
}
static HOST: NativeHost = NativeHost;

pub fn install_host() -> Result<(), String> {
    zcashjs_bindings_core::host::install(&HOST).map_err(String::from)
}

/// Held ownership of one storage directory; dropping releases the lock.
struct Lease {
    directory: PathBuf,
    _lock: std::fs::File,
}
impl Drop for Lease {
    fn drop(&mut self) {
        crate::vfs::forget(&self.directory);
    }
}

thread_local! {
    // Generations are per owner thread (per runtime), like the core's wallet domain.
    static LEASES: RefCell<HashMap<u32, Lease>> = RefCell::new(HashMap::new());
}

fn io_code(error: &std::io::Error) -> &'static str {
    match error.raw_os_error() {
        Some(libc::ENOSPC) => "STORAGE_QUOTA",
        #[cfg(not(target_os = "android"))]
        Some(libc::EDQUOT) => "STORAGE_QUOTA",
        Some(libc::EWOULDBLOCK) => "STORAGE_BUSY",
        // A WASI host refuses a second owner of a wallet directory with EBUSY.
        Some(libc::EBUSY) => "STORAGE_BUSY",
        _ => "STORAGE_ERROR",
    }
}

/// Why the wallet directory could not be created. A parent that is missing or not a
/// directory is the caller's path, not a storage fault (#432): the SDK creates only the
/// wallet directory itself.
fn create_code(error: &std::io::Error) -> &'static str {
    match error.kind() {
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => "INVALID_ARGUMENT",
        _ => io_code(error),
    }
}

#[cfg(unix)]
fn prepare_directory(directory: &Path) -> Result<(), String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    match std::fs::DirBuilder::new().mode(0o700).create(directory) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(create_code(&e).into()),
    }
    // Refuse symlinks, other owners and group/world access, like the Node host: the
    // wallet database is plaintext unless a key is given. A directory the app created
    // itself (0755 from NSFileManager or expo-file-system) is refused too, with its own
    // tag, reported as STORAGE_ERROR with that detail (#285).
    let meta = std::fs::symlink_metadata(directory).map_err(|e| io_code(&e))?;
    if !meta.is_dir()
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.permissions().mode() & 0o077 != 0
    {
        return Err(DIRECTORY_UNSAFE.into());
    }
    Ok(())
}

#[cfg(unix)]
fn lock(directory: &Path) -> Result<std::fs::File, String> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(directory.join("owner.lock"))
        .map_err(|e| io_code(&e))?;
    let take = || unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0;
    // The holder may be a runtime destroyed by a JS reload that is still finishing its
    // last call (a sync batch or a proof): it releases the directory when it exits, so
    // the reloaded app reopens instead of failing (#279).
    if !take() && !(crate::runtime::await_drained(DRAIN_WAIT) && take()) {
        return Err("STORAGE_BUSY".into());
    }
    Ok(file)
}

/// The longest an open waits for destroyed runtimes to release their directories.
#[cfg(unix)]
const DRAIN_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

// WASI (browsers and Node through the engine's WASI host) has no permission bits,
// owners or flock. The host's file layer is the sandbox: it serves only the
// application's storage and grants one owner per wallet directory by refusing a
// second open of `owner.lock` (OPFS sync access handles are exclusive; the Node
// host leases the file as node-fs.mjs does), which arrives here as STORAGE_BUSY.
#[cfg(target_os = "wasi")]
fn prepare_directory(directory: &Path) -> Result<(), String> {
    match std::fs::create_dir(directory) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(create_code(&e).into()),
    }
    let meta = std::fs::symlink_metadata(directory).map_err(|e| io_code(&e))?;
    if !meta.is_dir() {
        return Err("STORAGE_ERROR".into());
    }
    Ok(())
}

#[cfg(target_os = "wasi")]
fn lock(directory: &Path) -> Result<std::fs::File, String> {
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(directory.join("owner.lock"))
        .map_err(|e| io_code(&e).into())
}

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";

fn header(path: &Path) -> Result<Option<Vec<u8>>, String> {
    use std::io::Read;
    match std::fs::File::open(path) {
        Ok(file) => {
            let mut bytes = Vec::new();
            file.take(crate::vfs::HEADER as u64)
                .read_to_end(&mut bytes)
                .map_err(|e| io_code(&e))?;
            Ok(Some(bytes))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_code(&e).into()),
    }
}

/// Admission before SQLite opens anything (mirrors encryptStorage / checkUnencryptedStorage).
fn admit(directory: &Path, keys: Option<&crate::vfs::Keys>) -> Result<(), String> {
    // The wallet never uses WAL (journal_mode=TRUNCATE). A WAL or shared-memory file
    // beside it was planted, and SQLite before 3.54 can return uninitialized memory
    // for a crafted one (RUSTSEC-2026-0459, zcashlabs/zcashjs#90): refuse it.
    for name in ["wallet.db-wal", "wallet.db-shm"] {
        match std::fs::symlink_metadata(directory.join(name)) {
            Ok(_) => return Err("STORAGE_ERROR".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_code(&e).into()),
        }
    }
    for (name, kind) in [("wallet.db", 1u8), ("wallet.db-journal", 2u8)] {
        let Some(bytes) = header(&directory.join(name))? else {
            continue;
        };
        if bytes.is_empty() {
            continue;
        }
        let encrypted = bytes.len() >= 8 && bytes[..8] == crate::vfs::MAGIC[..];
        match keys {
            None => {
                if encrypted {
                    return Err(KEY_MISMATCH.into());
                }
            }
            Some(keys) => {
                if bytes.len() >= SQLITE_MAGIC.len()
                    && bytes[..SQLITE_MAGIC.len()] == SQLITE_MAGIC[..]
                {
                    return Err(KEY_MISMATCH.into());
                }
                if bytes.len() < crate::vfs::HEADER {
                    if kind == 1 {
                        return Err("STORAGE_ERROR".into());
                    }
                    continue;
                }
                if kind == 2 && !encrypted {
                    // A never-synced (all-zero) header is an empty journal; other damage is
                    // refused as storage damage, not as a wrong key (#120).
                    if bytes[..crate::vfs::HEADER].iter().all(|b| *b == 0) {
                        continue;
                    }
                    return Err("STORAGE_ERROR".into());
                }
                keys.admit(kind, &bytes).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

/// Open (creating if needed) the wallet in `directory` on the calling owner thread.
pub fn open(
    directory: &str,
    format: &str,
    parameters: &[u8],
    genesis: &[u8],
    key: Option<Vec<u8>>,
) -> Result<u32, String> {
    install_host()?;
    let directory = PathBuf::from(directory);
    if !directory.is_absolute() {
        return Err("INVALID_ARGUMENT".into());
    }
    let keys = match key {
        None => None,
        Some(mut key) => {
            let keys = crate::vfs::Keys::new(&key);
            zeroize::Zeroize::zeroize(&mut key);
            Some(keys.ok_or("INVALID_ARGUMENT")?)
        }
    };
    prepare_directory(&directory)?;
    // SQLite resolves symlinks before it opens a file, and app data directories reach
    // the wallet through symlinked ancestors on devices (Android /data/user/0 ->
    // /data/data, iOS /var -> /private/var). Use the resolved directory everywhere, so
    // the encryption VFS finds the keys registered for the file SQLite actually opens.
    let directory = std::fs::canonicalize(&directory).map_err(|e| io_code(&e))?;
    let encrypted = keys.is_some();
    let lock = lock(&directory)?;
    admit(&directory, keys.as_ref())?;
    if let Some(keys) = keys {
        crate::vfs::register(&directory, keys)?;
    }
    let lease = Lease {
        directory: directory.clone(),
        _lock: lock,
    };
    let database = directory.join("wallet.db");
    let generation = api::storage_initialize_path(
        database.to_str().ok_or("INVALID_ARGUMENT")?,
        format,
        parameters,
        genesis,
    )?;
    LEASES.with(|l| l.borrow_mut().insert(generation, lease));
    // Fail closed: a wallet opened with a key must be encrypted on disk.
    if encrypted && !header(&database)?.is_some_and(|bytes| bytes.starts_with(crate::vfs::MAGIC)) {
        let _ = close(generation);
        return Err("STORAGE_ERROR".into());
    }
    Ok(generation)
}

/// Close a wallet opened by `open` (or memory storage) and release its directory.
pub fn close(generation: u32) -> Result<(), String> {
    close_by(generation, std::time::Instant::now() + STOP_WAIT)
}

/// The longest closing wallets waits for their voting drivers to stop (#350): well
/// inside DRAIN_WAIT, so a reload's reopen does not fail with STORAGE_BUSY behind a
/// driver that is mid-proof.
#[cfg(feature = "voting")]
const STOP_WAIT: std::time::Duration = crate::voting::STOP_WAIT;
#[cfg(not(feature = "voting"))]
const STOP_WAIT: std::time::Duration = std::time::Duration::ZERO;
#[cfg(unix)]
const _: () = assert!(STOP_WAIT.as_secs() * 2 < DRAIN_WAIT.as_secs());

fn close_by(generation: u32, deadline: std::time::Instant) -> Result<(), String> {
    #[cfg(feature = "voting")]
    crate::voting::close_for_wallet(generation, deadline);
    #[cfg(not(feature = "voting"))]
    let _ = deadline;
    let result = api::storage_close(generation);
    // A failed close leaves the database invalid; the lease is still released so the
    // directory can be reopened after the runtime is destroyed.
    LEASES.with(|l| l.borrow_mut().remove(&generation));
    result
}

/// Close every wallet this owner thread opened from disk: a destroyed runtime's last
/// step, so its directories are released before its thread exits (#279).
pub fn close_all() {
    let generations: Vec<u32> = LEASES.with(|l| l.borrow().keys().copied().collect());
    // One wait for all of them, however many wallets the runtime had open.
    let deadline = std::time::Instant::now() + STOP_WAIT;
    for generation in generations {
        let _ = close_by(generation, deadline);
    }
}

/// The directory of wallet `generation`, opened from disk on this owner thread.
#[cfg(feature = "voting")]
pub fn directory(generation: u32) -> Option<PathBuf> {
    LEASES.with(|l| {
        l.borrow()
            .get(&generation)
            .map(|lease| lease.directory.clone())
    })
}

/// A voting database to open with zcash_voting, beside an encrypted wallet or not.
#[cfg(feature = "voting")]
pub struct VotingDatabase {
    pub open_as: String,
    pub file: PathBuf,
    pub encrypted: bool,
}

/// Resolves where wallet `generation` keeps its voting database: `path`, or
/// `voting.db` in the wallet's directory when `path` is empty. An encrypted wallet's
/// voting data is encrypted with the wallet's key (its own file kinds, so its own
/// file keys), which needs it in the wallet's directory as `voting.db`; anywhere
/// else is refused rather than left in plaintext. Admission runs before SQLite
/// opens anything, as for the wallet.
#[cfg(feature = "voting")]
pub fn voting_database(generation: Option<u32>, path: &str) -> Result<VotingDatabase, String> {
    let wallet = generation.and_then(directory);
    let file = if path.is_empty() {
        wallet.clone().ok_or("INVALID_ARGUMENT")?.join("voting.db")
    } else {
        let path = Path::new(path);
        if !path.is_absolute() {
            return Err("INVALID_ARGUMENT".into());
        }
        let name = path.file_name().ok_or("INVALID_ARGUMENT")?;
        std::fs::canonicalize(path.parent().ok_or("INVALID_ARGUMENT")?)
            .map_err(|e| io_code(&e))?
            .join(name)
    };
    let parent = file.parent().ok_or("INVALID_ARGUMENT")?;
    let encrypted_wallet = wallet
        .as_deref()
        .is_some_and(crate::vfs::encrypted_directory);
    let encrypted = crate::vfs::encrypted(&file);
    if encrypted_wallet && !encrypted {
        return Err("INVALID_ARGUMENT".into());
    }
    // An encrypted voting database must belong to an open wallet, so that it closes with
    // the wallet before its keys are forgotten (#102).
    if encrypted && wallet.as_deref() != file.parent() {
        return Err("INVALID_ARGUMENT".into());
    }
    let journal = PathBuf::from(format!(
        "{}-journal",
        file.to_str().ok_or("INVALID_ARGUMENT")?
    ));
    for (path, kind) in [
        (&file, crate::vfs::VOTING),
        (&journal, crate::vfs::VOTING + 1),
    ] {
        let Some(bytes) = header(path)? else { continue };
        if bytes.is_empty() {
            continue;
        }
        let sealed = bytes.len() >= 8 && bytes[..8] == crate::vfs::MAGIC[..];
        if !encrypted {
            if sealed && kind == crate::vfs::VOTING {
                return Err(KEY_MISMATCH.into());
            }
            continue;
        }
        if bytes.len() >= SQLITE_MAGIC.len() && bytes[..SQLITE_MAGIC.len()] == SQLITE_MAGIC[..] {
            return Err(KEY_MISMATCH.into());
        }
        if bytes.len() < crate::vfs::HEADER {
            if kind == crate::vfs::VOTING {
                return Err("STORAGE_ERROR".into());
            }
            continue;
        }
        if kind != crate::vfs::VOTING && !sealed {
            // A never-synced (all-zero) header is an empty journal; other damage is refused.
            if bytes[..crate::vfs::HEADER].iter().all(|b| *b == 0) {
                continue;
            }
            return Err("STORAGE_ERROR".into());
        }
        crate::vfs::admit(parent, kind, &bytes).map_err(|e| e.to_string())?;
    }
    let text = file.to_str().ok_or("INVALID_ARGUMENT")?;
    let open_as = if encrypted {
        format!("file:{}?vfs={}", uri_path(text), crate::vfs::NAME)
    } else {
        text.to_string()
    };
    Ok(VotingDatabase {
        open_as,
        file,
        encrypted,
    })
}

/// After zcash_voting opened (and migrated) it: fail closed if an encrypted
/// wallet's voting database is not encrypted on disk.
#[cfg(feature = "voting")]
pub fn voting_sealed(database: &VotingDatabase) -> Result<(), String> {
    if database.encrypted
        && !header(&database.file)?.is_some_and(|bytes| bytes.starts_with(crate::vfs::MAGIC))
    {
        return Err("STORAGE_ERROR".into());
    }
    Ok(())
}

/// Percent-encodes a filesystem path for an SQLite URI.
#[cfg(feature = "voting")]
fn uri_path(path: &str) -> String {
    path.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A wallet directory whose parent is missing, or is a file, is the caller's path
    /// (INVALID_ARGUMENT), not a storage fault (#432).
    #[cfg(unix)]
    #[test]
    fn a_missing_or_file_parent_is_an_invalid_argument() {
        let dir = std::env::temp_dir().join(format!("zakura-parent-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(
            prepare_directory(&dir.join("rel/ative")),
            Err("INVALID_ARGUMENT".to_string())
        );
        std::fs::write(dir.join("file"), b"").unwrap();
        assert_eq!(
            prepare_directory(&dir.join("file/wallet")),
            Err("INVALID_ARGUMENT".to_string())
        );
        assert_eq!(prepare_directory(&dir.join("wallet")), Ok(()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A plaintext database zeroes what it frees (#350).
    #[test]
    fn plaintext_databases_overwrite_what_they_free() {
        let dir = std::env::temp_dir().join(format!("zakura-secure-delete-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("wallet.db");
        let flags =
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_CREATE;
        let secure = |conn: &rusqlite::Connection| -> i64 {
            conn.query_row("PRAGMA secure_delete", [], |r| r.get(0))
                .unwrap()
        };
        let conn = HOST.open(path.to_str().unwrap(), flags).unwrap();
        HOST.configure(&conn, false).unwrap();
        assert_eq!(secure(&conn), 1);
        // Freed rows leave no trace in the file.
        let secret = "zakura-secure-delete-canary";
        conn.execute_batch("CREATE TABLE t(x TEXT);").unwrap();
        conn.execute("INSERT INTO t VALUES (?1)", [secret.repeat(64)])
            .unwrap();
        conn.execute_batch("DELETE FROM t;").unwrap();
        drop(conn);
        let bytes = std::fs::read(&path).unwrap();
        assert!(!bytes.windows(secret.len()).any(|w| w == secret.as_bytes()));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
