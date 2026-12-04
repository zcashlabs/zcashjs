//! `zakura-enc`: authenticated at-rest encryption as a SQLite VFS shim.
//!
//! Byte-compatible port of zcash.js `src/runtime/encrypted-storage.ts`:
//! - `wallet.db`: 64-byte header, then fixed 4096-byte plaintext blocks stored as
//!   nonce(12) || AES-256-GCM ciphertext || tag(16), block index (LE u64) as AAD.
//! - `wallet.db-journal`: header, then append-only frames
//!   [len u32][flags u32][offset u64] || nonce || ciphertext || tag,
//!   AAD = frame header || sequence (LE u64); parsing stops at the first bad frame.
//! - Header: "ZJSWENC1", kind byte, zero padding, 32-byte salt at 16, truncated
//!   HMAC-SHA256 check at 48. File key = HKDF-SHA256(master, salt, info).
//! - `voting.db` / `voting.db-journal` (zcash_voting's database, voting engine only):
//!   the same two formats as kinds 3 and 4, so their file keys are domain-separated
//!   from the wallet's under the same master key.
//!
//! Only those files, in directories registered with a key, are encrypted; every
//! other file and all locking pass through to the platform's default VFS, except
//! WAL files (`-wal`, `-shm`), which a registered directory refuses: they would hold
//! plaintext pages. The encrypted files offer no shared memory, so SQLite keeps a
//! rollback journal for them.
//!
//! Crash safety: encrypted files report a 4096-byte sector (one logical block) and no
//! atomic guarantees, so SQLite journals each block before rewriting it and restores a
//! torn write within that block's frame. Frames (4124 bytes after a 64-byte header) do
//! not align with physical sectors, and no sector size makes SQLite journal both
//! neighbours of every block. So, like SQLite's own unix VFS (power-safe overwrite, its
//! default since 3.7.10), the format relies on the platform never corrupting bytes a
//! write did not cover. The VFS only ever writes a frame's own bytes (#121).
use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce, Tag};
use hmac::{Hmac, Mac};
use rusqlite::ffi;
use sha2::Sha256;
use std::collections::HashMap;
use std::ffi::{CStr, c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once, Weak};
use zeroize::{Zeroize, Zeroizing};

pub const NAME: &str = "zakura-enc";
pub const MAGIC: &[u8; 8] = b"ZJSWENC1";
pub const HEADER: usize = 64;
const SALT_AT: usize = 16;
const CHECK_AT: usize = 48;
const CHECK: usize = 16;
const BLOCK: u64 = 4096;
const NONCE: usize = 12;
const TAG: usize = 16;
const FRAME: u64 = BLOCK + (NONCE + TAG) as u64;
const LOG_FRAME_HEADER: usize = 16;

#[derive(Debug)]
pub enum AdmitError {
    Mismatch,
    Io,
}
impl std::fmt::Display for AdmitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            AdmitError::Mismatch => crate::storage::KEY_MISMATCH,
            AdmitError::Io => "STORAGE_ERROR",
        })
    }
}

pub struct Keys {
    master: [u8; 32],
    /// Set when the wallet closes (`forget`): files still open with these keys fail
    /// every read, write and truncation from then on (#350).
    revoked: AtomicBool,
}
impl Drop for Keys {
    // `zeroize`: a plain store to a value about to be freed is removed as dead (#349).
    fn drop(&mut self) {
        self.master.zeroize();
    }
}

impl Keys {
    pub fn new(master: &[u8]) -> Option<Self> {
        Some(Self {
            master: master.try_into().ok()?,
            revoked: AtomicBool::new(false),
        })
    }

    fn check(&self, kind: u8, salt: &[u8]) -> [u8; CHECK] {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&self.master).expect("hmac key");
        mac.update(b"zcash.js wallet storage check v1");
        mac.update(&[kind]);
        mac.update(salt);
        mac.finalize().into_bytes()[..CHECK].try_into().unwrap()
    }

    fn file_key(&self, kind: u8, salt: &[u8]) -> [u8; 32] {
        let mut key = [0; 32];
        hkdf::Hkdf::<Sha256>::new(Some(salt), &self.master)
            .expand(
                format!("zcash.js wallet storage v1/{kind}").as_bytes(),
                &mut key,
            )
            .expect("hkdf length");
        key
    }

    fn header(&self, kind: u8) -> Result<([u8; HEADER], [u8; 32]), c_int> {
        let mut header = [0u8; HEADER];
        header[..8].copy_from_slice(MAGIC);
        header[8] = kind;
        getrandom::fill(&mut header[SALT_AT..SALT_AT + 32]).map_err(|_| IOERR)?;
        let check = self.check(kind, &header[SALT_AT..SALT_AT + 32]);
        header[CHECK_AT..CHECK_AT + CHECK].copy_from_slice(&check);
        let key = self.file_key(kind, &header[SALT_AT..SALT_AT + 32]);
        Ok((header, key))
    }

    /// Validate a complete header and return its file key.
    pub fn admit(&self, kind: u8, header: &[u8]) -> Result<[u8; 32], AdmitError> {
        if header.len() < HEADER || header[..8] != MAGIC[..] {
            return Err(AdmitError::Mismatch);
        }
        if header[8] != kind || header[9..SALT_AT].iter().any(|b| *b != 0) {
            return Err(AdmitError::Io);
        }
        let salt = &header[SALT_AT..SALT_AT + 32];
        let expected = self.check(kind, salt);
        let actual = &header[CHECK_AT..CHECK_AT + CHECK];
        // Constant-time comparison.
        if expected
            .iter()
            .zip(actual)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            != 0
        {
            return Err(AdmitError::Mismatch);
        }
        Ok(self.file_key(kind, salt))
    }
}

/// Fails (an I/O error to SQLite) without entropy or when encryption fails (#285).
fn seal(key: &[u8; 32], plain: &[u8], aad: &[u8]) -> Result<Vec<u8>, c_int> {
    let mut out = vec![0u8; NONCE + plain.len() + TAG];
    getrandom::fill(&mut out[..NONCE]).map_err(|_| IOERR)?;
    out[NONCE..NONCE + plain.len()].copy_from_slice(plain);
    let sealed = Aes256Gcm::new_from_slice(key).ok().and_then(|cipher| {
        let nonce = *Nonce::from_slice(&out[..NONCE]);
        cipher
            .encrypt_in_place_detached(&nonce, aad, &mut out[NONCE..NONCE + plain.len()])
            .ok()
    });
    let Some(tag) = sealed else {
        out.zeroize();
        return Err(IOERR);
    };
    out[NONCE + plain.len()..].copy_from_slice(&tag);
    Ok(out)
}

/// The plaintext, wiped when dropped, on every path (an early `?` return among them).
fn open_sealed(key: &[u8; 32], sealed: &[u8], aad: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    let length = sealed.len().checked_sub(NONCE + TAG)?;
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let mut plain = Zeroizing::new(sealed[NONCE..NONCE + length].to_vec());
    let tag = Tag::from_slice(&sealed[NONCE + length..]);
    cipher
        .decrypt_in_place_detached(Nonce::from_slice(&sealed[..NONCE]), aad, &mut plain, tag)
        .ok()?;
    Some(plain)
}

// ---- registration -----------------------------------------------------------------

enum Entry {
    Live(Arc<Keys>),
    /// Forgotten keys some file still holds open: a voting driver detached when its
    /// wallet closed (#350). Until the last such file closes, the directory's encrypted
    /// files cannot be opened, since the platform VFS would write them in plaintext.
    Revoked(Weak<Keys>),
}

static DIRECTORIES: Mutex<Option<HashMap<PathBuf, Entry>>> = Mutex::new(None);

pub fn register(directory: &Path, keys: Keys) -> Result<(), String> {
    install()?;
    DIRECTORIES
        .lock()
        .map_err(|_| "DOMAIN_INVALID")?
        .get_or_insert_with(HashMap::new)
        .insert(directory.to_path_buf(), Entry::Live(Arc::new(keys)));
    Ok(())
}
/// Forgets and revokes the directory's keys as its wallet closes: nothing may read or
/// write its encrypted files after that, not even a file opened before (#296, #350).
pub fn forget(directory: &Path) {
    let mut directories = DIRECTORIES.lock().unwrap_or_else(|p| p.into_inner());
    let Some(directories) = directories.as_mut() else {
        return;
    };
    if let Some(Entry::Live(keys)) = directories.remove(directory) {
        keys.revoked.store(true, Ordering::Release);
        if Arc::strong_count(&keys) > 1 {
            directories.insert(
                directory.to_path_buf(),
                Entry::Revoked(Arc::downgrade(&keys)),
            );
        }
    }
    // Revoked keys no file holds any more fence nothing.
    directories.retain(|_, entry| match entry {
        Entry::Live(_) => true,
        Entry::Revoked(keys) => keys.strong_count() > 0,
    });
}
/// Encrypted file kinds: odd kinds are databases (page format), even kinds their
/// rollback journals (log format).
pub const WALLET: u8 = 1;
pub const VOTING: u8 = 3;
pub fn kind_of(name: &str) -> Option<u8> {
    match name {
        "wallet.db" => Some(WALLET),
        "wallet.db-journal" => Some(WALLET + 1),
        "voting.db" => Some(VOTING),
        "voting.db-journal" => Some(VOTING + 1),
        _ => None,
    }
}
const fn is_database(kind: u8) -> bool {
    kind % 2 == 1
}
fn registered(directory: &Path) -> Option<Arc<Keys>> {
    match DIRECTORIES.lock().ok()?.as_ref()?.get(directory)? {
        Entry::Live(keys) => Some(keys.clone()),
        Entry::Revoked(_) => None,
    }
}
/// Whether `directory`'s forgotten keys are still held by an open file.
fn fenced(directory: &Path) -> bool {
    DIRECTORIES
        .lock()
        .ok()
        .and_then(|d| match d.as_ref()?.get(directory)? {
            Entry::Revoked(keys) => Some(keys.strong_count() > 0),
            Entry::Live(_) => None,
        })
        .unwrap_or(false)
}
fn keys_for(path: &Path) -> Option<(Arc<Keys>, u8)> {
    let kind = kind_of(path.file_name()?.to_str()?)?;
    Some((registered(path.parent()?)?, kind))
}
/// Whether `path` is a database this VFS encrypts (its directory has keys).
pub fn encrypted(path: &Path) -> bool {
    keys_for(path).is_some_and(|(_, kind)| is_database(kind))
}
/// Whether `directory` holds an encrypted wallet.
#[cfg(feature = "voting")]
pub fn encrypted_directory(directory: &Path) -> bool {
    registered(directory).is_some()
}
/// The keys of an encrypted directory, for admitting its files before SQLite opens them.
#[cfg(feature = "voting")]
pub fn admit(directory: &Path, kind: u8, header: &[u8]) -> Result<(), AdmitError> {
    registered(directory)
        .ok_or(AdmitError::Io)?
        .admit(kind, header)
        .map(|mut key| key.zeroize())
}
fn wal_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with("-wal") || n.ends_with("-shm"))
        && path
            .parent()
            .is_some_and(|d| registered(d).is_some() || fenced(d))
}
/// An encrypted file of a fenced directory (see [`Entry::Revoked`]).
fn fenced_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .and_then(kind_of)
        .is_some()
        && path.parent().is_some_and(fenced)
}

// ---- encrypted file state (ports of PageFile / LogFile) -------------------------

/// Physical access to the underlying platform file.
struct Real(*mut ffi::sqlite3_file);
impl Real {
    fn methods(&self) -> &ffi::sqlite3_io_methods {
        unsafe { &*(*self.0).pMethods }
    }
    fn size(&self) -> Result<u64, c_int> {
        let mut size: ffi::sqlite3_int64 = 0;
        let rc = unsafe { (self.methods().xFileSize.unwrap())(self.0, &mut size) };
        if rc != ffi::SQLITE_OK {
            Err(rc)
        } else {
            Ok(size as u64)
        }
    }
    /// Read up to `buf.len()` bytes at `at`; returns the count actually present.
    fn read(&self, buf: &mut [u8], at: u64) -> Result<usize, c_int> {
        let size = self.size()?;
        if at >= size || buf.is_empty() {
            return Ok(0);
        }
        let n = buf.len().min((size - at) as usize);
        let rc = unsafe {
            (self.methods().xRead.unwrap())(self.0, buf.as_mut_ptr().cast(), n as c_int, at as i64)
        };
        if rc != ffi::SQLITE_OK {
            return Err(ffi::SQLITE_IOERR_READ);
        }
        Ok(n)
    }
    fn write(&self, buf: &[u8], at: u64) -> Result<(), c_int> {
        let rc = unsafe {
            (self.methods().xWrite.unwrap())(
                self.0,
                buf.as_ptr().cast(),
                buf.len() as c_int,
                at as i64,
            )
        };
        if rc != ffi::SQLITE_OK {
            Err(rc)
        } else {
            Ok(())
        }
    }
    fn truncate(&self, size: u64) -> Result<(), c_int> {
        let rc = unsafe { (self.methods().xTruncate.unwrap())(self.0, size as i64) };
        if rc != ffi::SQLITE_OK {
            Err(rc)
        } else {
            Ok(())
        }
    }
}

const IOERR: c_int = ffi::SQLITE_IOERR;

struct PageFile {
    keys: Arc<Keys>,
    kind: u8,
    key: Option<[u8; 32]>,
    length: u64,
}
impl PageFile {
    fn open(real: &Real, keys: Arc<Keys>, kind: u8) -> Result<Self, c_int> {
        let physical = real.size()?;
        let mut file = PageFile {
            keys,
            kind,
            key: None,
            length: 0,
        };
        if physical == 0 {
            return Ok(file);
        }
        if physical < HEADER as u64 {
            return Err(IOERR);
        }
        let mut header = [0u8; HEADER];
        if real.read(&mut header, 0)? != HEADER {
            return Err(IOERR);
        }
        file.key = Some(file.keys.admit(file.kind, &header).map_err(|_| IOERR)?);
        file.length = Self::logical(physical);
        Ok(file)
    }
    /// The plaintext length a physical size encodes (header, then whole frames and a
    /// last partial frame). A tail without room for any ciphertext is an interrupted
    /// append; ignore it.
    fn logical(physical: u64) -> u64 {
        let body = physical.saturating_sub(HEADER as u64);
        let (blocks, tail) = (body / FRAME, body % FRAME);
        blocks * BLOCK + tail.saturating_sub((NONCE + TAG) as u64)
    }
    /// Re-reads the length (and, for a file another connection created, its key) from
    /// disk. Writes go through to the file at once, so the physical size always encodes
    /// the length; a handle that only tracked its own writes would miss growth and
    /// truncation by other connections to the same database (#99).
    fn refresh(&mut self, real: &Real) -> Result<(), c_int> {
        let physical = real.size()?;
        if physical == 0 {
            // Truncated to nothing: the next write starts a new header.
            if let Some(key) = self.key.as_mut() {
                key.zeroize();
            }
            self.key = None;
            self.length = 0;
            return Ok(());
        }
        if physical < HEADER as u64 {
            return Err(IOERR);
        }
        if self.key.is_none() {
            let mut header = [0u8; HEADER];
            if real.read(&mut header, 0)? != HEADER {
                return Err(IOERR);
            }
            self.key = Some(self.keys.admit(self.kind, &header).map_err(|_| IOERR)?);
        }
        self.length = Self::logical(physical);
        Ok(())
    }
    fn block_length(&self, index: u64) -> usize {
        BLOCK.min(self.length.saturating_sub(index * BLOCK)) as usize
    }
    fn read_block(&self, real: &Real, index: u64) -> Result<Zeroizing<Vec<u8>>, c_int> {
        let length = self.block_length(index);
        if length == 0 {
            return Ok(Zeroizing::new(Vec::new()));
        }
        let mut sealed = vec![0u8; length + NONCE + TAG];
        if real.read(&mut sealed, HEADER as u64 + index * FRAME)? != sealed.len() {
            return Err(IOERR);
        }
        open_sealed(
            self.key.as_ref().ok_or(IOERR)?,
            &sealed,
            &index.to_le_bytes(),
        )
        .ok_or(IOERR)
    }
    fn write_block(&mut self, real: &Real, index: u64, plain: &[u8]) -> Result<(), c_int> {
        if self.key.is_none() {
            let (header, key) = self.keys.header(self.kind)?;
            real.write(&header, 0)?;
            self.key = Some(key);
        }
        let sealed = seal(self.key.as_ref().ok_or(IOERR)?, plain, &index.to_le_bytes())?;
        real.write(&sealed, HEADER as u64 + index * FRAME)
    }
    fn read(&self, real: &Real, target: &mut [u8], at: u64) -> Result<usize, c_int> {
        let end = (at + target.len() as u64).min(self.length);
        let mut position = at;
        let mut done = 0;
        while position < end {
            let index = position / BLOCK;
            let offset = (position - index * BLOCK) as usize;
            let mut plain = self.read_block(real, index)?;
            let count = (plain.len() - offset).min((end - position) as usize);
            target[(position - at) as usize..(position - at) as usize + count]
                .copy_from_slice(&plain[offset..offset + count]);
            plain.zeroize();
            position += count as u64;
            done += count;
        }
        Ok(done)
    }
    fn write(&mut self, real: &Real, source: &[u8], at: u64) -> Result<(), c_int> {
        // Writing beyond the end first extends the file with zero bytes.
        while self.length < at {
            let gap = (at - self.length).min(BLOCK - self.length % BLOCK);
            let length = self.length;
            self.write(real, &vec![0u8; gap as usize], length)?;
        }
        let end = at + source.len() as u64;
        let mut position = at;
        while position < end {
            let index = position / BLOCK;
            let start = index * BLOCK;
            let from = (position - start) as usize;
            let to = ((end).min(start + BLOCK) - start) as usize;
            let existing = self.block_length(index);
            let mut plain = if from == 0 && to >= existing {
                Zeroizing::new(
                    source[(position - at) as usize..(position - at) as usize + to].to_vec(),
                )
            } else {
                let mut block = Zeroizing::new(vec![0u8; existing.max(to)]);
                if existing > 0 {
                    let mut old = self.read_block(real, index)?;
                    block[..old.len()].copy_from_slice(&old);
                    old.zeroize();
                }
                block[from..to].copy_from_slice(
                    &source[(position - at) as usize..(position - at) as usize + to - from],
                );
                block
            };
            self.write_block(real, index, &plain)?;
            self.length = self.length.max(start + plain.len() as u64);
            plain.zeroize();
            position = start + to as u64;
        }
        Ok(())
    }
    fn truncate(&mut self, real: &Real, size: u64) -> Result<(), c_int> {
        if size >= self.length {
            if size > self.length {
                self.write(real, &[], size)?;
            }
            return Ok(());
        }
        let (blocks, rest) = (size / BLOCK, size % BLOCK);
        if rest != 0 {
            let mut old = self.read_block(real, blocks)?;
            self.write_block(real, blocks, &old[..rest as usize])?;
            old.zeroize();
            real.truncate(HEADER as u64 + blocks * FRAME + NONCE as u64 + rest + TAG as u64)?;
        } else {
            real.truncate(if self.key.is_some() {
                HEADER as u64 + blocks * FRAME
            } else {
                0
            })?;
        }
        self.length = size;
        Ok(())
    }
}
impl Drop for PageFile {
    fn drop(&mut self) {
        if let Some(k) = self.key.as_mut() {
            k.zeroize();
        }
    }
}

struct LogFile {
    keys: Arc<Keys>,
    kind: u8,
    key: Option<[u8; 32]>,
    data: Vec<u8>,
    length: usize,
    end: u64,
    sequence: u64,
}
impl LogFile {
    fn open(real: &Real, keys: Arc<Keys>, kind: u8, read_only: bool) -> Result<Self, c_int> {
        let mut file = LogFile {
            keys,
            kind,
            key: None,
            data: Vec::new(),
            length: 0,
            end: 0,
            sequence: 0,
        };
        let physical = real.size()?;
        if physical == 0 {
            return Ok(file);
        }
        if physical < HEADER as u64 {
            // An interrupted first header write: no frame was ever durable.
            if !read_only {
                real.truncate(0)?;
            }
            return Ok(file);
        }
        let mut bytes = vec![0u8; physical as usize];
        if real.read(&mut bytes, 0)? != bytes.len() {
            return Err(IOERR);
        }
        if bytes[..MAGIC.len()] != MAGIC[..] {
            // A header that was never synced (still zeros after a power loss): SQLite syncs
            // the journal before touching the database, so nothing depends on it (#120).
            // Anything else in its place is damage and fails closed: truncating it could
            // drop a rollback the database needs.
            if bytes[..HEADER].iter().any(|b| *b != 0) {
                return Err(IOERR);
            }
            if !read_only {
                real.truncate(0)?;
            }
            return Ok(file);
        }
        let parsed = (|| -> Result<(), c_int> {
            file.key = Some(
                file.keys
                    .admit(file.kind, &bytes[..HEADER])
                    .map_err(|_| IOERR)?,
            );
            file.end = HEADER as u64;
            while file.end as usize + LOG_FRAME_HEADER + NONCE + TAG <= bytes.len() {
                let at = file.end as usize;
                let header: [u8; LOG_FRAME_HEADER] =
                    bytes[at..at + LOG_FRAME_HEADER].try_into().unwrap();
                let length = u32::from_le_bytes(header[0..4].try_into().unwrap()) as usize;
                let flags = u32::from_le_bytes(header[4..8].try_into().unwrap());
                let offset = u64::from_le_bytes(header[8..16].try_into().unwrap());
                if flags > 1 || (flags == 1 && length != 0) || offset > (1u64 << 53) - 1 {
                    break;
                }
                let frame_end = at + LOG_FRAME_HEADER + NONCE + length + TAG;
                if frame_end > bytes.len() {
                    break;
                }
                let Some(mut plain) = open_sealed(
                    file.key.as_ref().unwrap(),
                    &bytes[at + LOG_FRAME_HEADER..frame_end],
                    &file.aad(&header),
                ) else {
                    break;
                };
                if flags == 1 {
                    file.resize(offset as usize);
                } else {
                    file.place(&plain, offset as usize);
                }
                plain.zeroize();
                file.sequence += 1;
                file.end = frame_end as u64;
            }
            Ok(())
        })();
        bytes.zeroize();
        parsed?;
        // Drop an unauthenticated tail so later appends follow the last valid frame.
        if file.end < physical && !read_only {
            real.truncate(file.end)?;
        }
        Ok(file)
    }
    fn aad(&self, header: &[u8]) -> Vec<u8> {
        let mut aad = header.to_vec();
        aad.extend_from_slice(&self.sequence.to_le_bytes());
        aad
    }
    fn reserve(&mut self, size: usize) {
        if size <= self.data.len() {
            return;
        }
        let mut next = vec![0u8; size.max(self.data.len() * 2).max(BLOCK as usize)];
        next[..self.length].copy_from_slice(&self.data[..self.length]);
        self.data.zeroize();
        self.data = next;
    }
    fn resize(&mut self, size: usize) {
        self.reserve(size);
        if size < self.length {
            self.data[size..self.length].zeroize();
        }
        self.length = size;
    }
    fn place(&mut self, plain: &[u8], offset: usize) {
        self.reserve(offset + plain.len());
        self.data[offset..offset + plain.len()].copy_from_slice(plain);
        self.length = self.length.max(offset + plain.len());
    }
    fn append(&mut self, real: &Real, flags: u32, offset: u64, plain: &[u8]) -> Result<(), c_int> {
        if self.key.is_none() {
            let (header, key) = self.keys.header(self.kind)?;
            real.write(&header, 0)?;
            self.key = Some(key);
            self.end = HEADER as u64;
            self.sequence = 0;
        }
        let mut header = [0u8; LOG_FRAME_HEADER];
        header[0..4].copy_from_slice(&(plain.len() as u32).to_le_bytes());
        header[4..8].copy_from_slice(&flags.to_le_bytes());
        header[8..16].copy_from_slice(&offset.to_le_bytes());
        let mut frame = header.to_vec();
        let key = self.key.as_ref().ok_or(IOERR)?;
        frame.extend_from_slice(&seal(key, plain, &self.aad(&header))?);
        real.write(&frame, self.end)?;
        self.end += frame.len() as u64;
        self.sequence += 1;
        Ok(())
    }
    fn read(&self, target: &mut [u8], at: u64) -> usize {
        let count = (target.len() as u64).min((self.length as u64).saturating_sub(at)) as usize;
        target[..count].copy_from_slice(&self.data[at as usize..at as usize + count]);
        count
    }
    fn write(&mut self, real: &Real, source: &[u8], at: u64) -> Result<(), c_int> {
        self.append(real, 0, at, source)?;
        self.place(source, at as usize);
        Ok(())
    }
    fn truncate(&mut self, real: &Real, size: u64) -> Result<(), c_int> {
        if size == 0 {
            real.truncate(0)?;
            if let Some(k) = self.key.as_mut() {
                k.zeroize();
            }
            self.key = None;
            self.end = 0;
            self.sequence = 0;
            self.resize(0);
            return Ok(());
        }
        if size as usize == self.length {
            return Ok(());
        }
        self.append(real, 1, size, &[])?;
        self.resize(size as usize);
        Ok(())
    }
}
impl Drop for LogFile {
    fn drop(&mut self) {
        if let Some(k) = self.key.as_mut() {
            k.zeroize();
        }
        self.data.zeroize();
    }
}

enum Encrypted {
    Page(PageFile),
    Log(LogFile),
}
impl Encrypted {
    /// Whether the file's keys were revoked: its wallet closed (#350).
    fn revoked(&self) -> bool {
        let keys = match self {
            Encrypted::Page(p) => &p.keys,
            Encrypted::Log(l) => &l.keys,
        };
        keys.revoked.load(Ordering::Acquire)
    }
}
struct State {
    file: Encrypted,
    read_only: bool,
}

// ---- SQLite VFS plumbing -----------------------------------------------------------

#[repr(C)]
struct EncFile {
    base: ffi::sqlite3_file,
    state: *mut State,
    real: *mut ffi::sqlite3_file,
}

fn real_offset() -> usize {
    (std::mem::size_of::<EncFile>() + 15) & !15
}

/// SQLite calls these from C: a panic fails that operation with `failed` instead of
/// unwinding across `extern "C"`, which would abort the process (#285).
fn guarded(failed: c_int, f: impl FnOnce() -> c_int) -> c_int {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or(failed)
}

unsafe fn parts<'a>(file: *mut ffi::sqlite3_file) -> (&'a mut State, Real) {
    let f = file as *mut EncFile;
    unsafe { (&mut *(*f).state, Real((*f).real)) }
}

unsafe extern "C" fn x_close(file: *mut ffi::sqlite3_file) -> c_int {
    guarded(ffi::SQLITE_IOERR_CLOSE, || {
        let f = file as *mut EncFile;
        unsafe {
            let real = (*f).real;
            let rc = ((*(*real).pMethods).xClose.unwrap())(real);
            drop(Box::from_raw((*f).state));
            (*f).state = std::ptr::null_mut();
            rc
        }
    })
}
unsafe extern "C" fn x_read(
    file: *mut ffi::sqlite3_file,
    buf: *mut c_void,
    amount: c_int,
    offset: ffi::sqlite3_int64,
) -> c_int {
    guarded(ffi::SQLITE_IOERR_READ, || {
        let (state, real) = unsafe { parts(file) };
        if state.file.revoked() {
            return ffi::SQLITE_IOERR_READ;
        }
        let target = unsafe { std::slice::from_raw_parts_mut(buf as *mut u8, amount as usize) };
        let read = match &state.file {
            Encrypted::Page(p) => p.read(&real, target, offset as u64),
            Encrypted::Log(l) => Ok(l.read(target, offset as u64)),
        };
        match read {
            Ok(n) if n == target.len() => ffi::SQLITE_OK,
            Ok(n) => {
                target[n..].iter_mut().for_each(|b| *b = 0);
                ffi::SQLITE_IOERR_SHORT_READ
            }
            Err(_) => ffi::SQLITE_IOERR_READ,
        }
    })
}
unsafe extern "C" fn x_write(
    file: *mut ffi::sqlite3_file,
    buf: *const c_void,
    amount: c_int,
    offset: ffi::sqlite3_int64,
) -> c_int {
    guarded(ffi::SQLITE_IOERR_WRITE, || {
        let (state, real) = unsafe { parts(file) };
        if state.read_only {
            return ffi::SQLITE_READONLY;
        }
        if state.file.revoked() {
            return ffi::SQLITE_IOERR_WRITE;
        }
        let source = unsafe { std::slice::from_raw_parts(buf as *const u8, amount as usize) };
        let result = match &mut state.file {
            Encrypted::Page(p) => p.write(&real, source, offset as u64),
            Encrypted::Log(l) => l.write(&real, source, offset as u64),
        };
        if result.is_ok() {
            ffi::SQLITE_OK
        } else {
            ffi::SQLITE_IOERR_WRITE
        }
    })
}
unsafe extern "C" fn x_truncate(file: *mut ffi::sqlite3_file, size: ffi::sqlite3_int64) -> c_int {
    guarded(ffi::SQLITE_IOERR_TRUNCATE, || {
        let (state, real) = unsafe { parts(file) };
        if state.file.revoked() {
            return ffi::SQLITE_IOERR_TRUNCATE;
        }
        let result = match &mut state.file {
            Encrypted::Page(p) => p.truncate(&real, size as u64),
            Encrypted::Log(l) => l.truncate(&real, size as u64),
        };
        if result.is_ok() {
            ffi::SQLITE_OK
        } else {
            ffi::SQLITE_IOERR_TRUNCATE
        }
    })
}
unsafe extern "C" fn x_sync(file: *mut ffi::sqlite3_file, flags: c_int) -> c_int {
    guarded(ffi::SQLITE_IOERR_FSYNC, || {
        let (_, real) = unsafe { parts(file) };
        unsafe { (real.methods().xSync.unwrap())(real.0, flags) }
    })
}
unsafe extern "C" fn x_file_size(
    file: *mut ffi::sqlite3_file,
    size: *mut ffi::sqlite3_int64,
) -> c_int {
    guarded(ffi::SQLITE_IOERR_FSTAT, || {
        let (state, real) = unsafe { parts(file) };
        let logical = match &mut state.file {
            Encrypted::Page(p) => match p.refresh(&real) {
                Ok(()) => p.length,
                Err(code) => return code,
            },
            Encrypted::Log(l) => l.length as u64,
        };
        unsafe {
            *size = logical as i64;
        }
        ffi::SQLITE_OK
    })
}
unsafe extern "C" fn x_lock(file: *mut ffi::sqlite3_file, level: c_int) -> c_int {
    guarded(ffi::SQLITE_IOERR_LOCK, || {
        let (state, real) = unsafe { parts(file) };
        let rc = unsafe { (real.methods().xLock.unwrap())(real.0, level) };
        // Another connection may have changed the database while this one held no lock.
        if rc == ffi::SQLITE_OK
            && level == ffi::SQLITE_LOCK_SHARED
            && let Encrypted::Page(page) = &mut state.file
            && let Err(code) = page.refresh(&real)
        {
            return code;
        }
        rc
    })
}
unsafe extern "C" fn x_unlock(file: *mut ffi::sqlite3_file, level: c_int) -> c_int {
    guarded(ffi::SQLITE_IOERR_UNLOCK, || {
        let (_, real) = unsafe { parts(file) };
        unsafe { (real.methods().xUnlock.unwrap())(real.0, level) }
    })
}
unsafe extern "C" fn x_check_reserved(file: *mut ffi::sqlite3_file, out: *mut c_int) -> c_int {
    guarded(ffi::SQLITE_IOERR_CHECKRESERVEDLOCK, || {
        let (_, real) = unsafe { parts(file) };
        unsafe { (real.methods().xCheckReservedLock.unwrap())(real.0, out) }
    })
}
unsafe extern "C" fn x_file_control(
    file: *mut ffi::sqlite3_file,
    op: c_int,
    arg: *mut c_void,
) -> c_int {
    guarded(ffi::SQLITE_IOERR, || {
        // Physical preallocation would add bytes the frame layout reads as data.
        if op == ffi::SQLITE_FCNTL_SIZE_HINT || op == ffi::SQLITE_FCNTL_CHUNK_SIZE {
            return ffi::SQLITE_OK;
        }
        let (_, real) = unsafe { parts(file) };
        unsafe { (real.methods().xFileControl.unwrap())(real.0, op, arg) }
    })
}
unsafe extern "C" fn x_sector_size(_: *mut ffi::sqlite3_file) -> c_int {
    BLOCK as c_int
}
unsafe extern "C" fn x_device_characteristics(_: *mut ffi::sqlite3_file) -> c_int {
    0
}

static METHODS: ffi::sqlite3_io_methods = ffi::sqlite3_io_methods {
    iVersion: 1,
    xClose: Some(x_close),
    xRead: Some(x_read),
    xWrite: Some(x_write),
    xTruncate: Some(x_truncate),
    xSync: Some(x_sync),
    xFileSize: Some(x_file_size),
    xLock: Some(x_lock),
    xUnlock: Some(x_unlock),
    xCheckReservedLock: Some(x_check_reserved),
    xFileControl: Some(x_file_control),
    xSectorSize: Some(x_sector_size),
    xDeviceCharacteristics: Some(x_device_characteristics),
    xShmMap: None,
    xShmLock: None,
    xShmBarrier: None,
    xShmUnmap: None,
    xFetch: None,
    xUnfetch: None,
};

fn base(vfs: *mut ffi::sqlite3_vfs) -> *mut ffi::sqlite3_vfs {
    unsafe { (*vfs).pAppData as *mut ffi::sqlite3_vfs }
}

unsafe extern "C" fn v_open(
    vfs: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    file: *mut ffi::sqlite3_file,
    flags: c_int,
    out: *mut c_int,
) -> c_int {
    guarded(ffi::SQLITE_CANTOPEN, || {
        let base = base(vfs);
        let path = if name.is_null() {
            None
        } else {
            unsafe { CStr::from_ptr(name) }
                .to_str()
                .ok()
                .map(PathBuf::from)
        };
        // A WAL beside encrypted databases would hold their pages in plaintext.
        if path.as_deref().is_some_and(wal_file) {
            return ffi::SQLITE_CANTOPEN;
        }
        // Its wallet closed while a detached voting driver still had the database open:
        // a new journal from the platform VFS would hold its pages in plaintext (#350).
        if path.as_deref().is_some_and(fenced_file) {
            return ffi::SQLITE_CANTOPEN;
        }
        let target = path.as_deref().and_then(keys_for);
        let wanted = flags & (ffi::SQLITE_OPEN_MAIN_DB | ffi::SQLITE_OPEN_MAIN_JOURNAL);
        let Some((keys, kind)) = target.filter(|(_, kind)| {
            wanted
                == if is_database(*kind) {
                    ffi::SQLITE_OPEN_MAIN_DB
                } else {
                    ffi::SQLITE_OPEN_MAIN_JOURNAL
                }
        }) else {
            // Not an encrypted wallet file: the platform VFS owns this file entirely.
            return unsafe { ((*base).xOpen.unwrap())(base, name, file, flags, out) };
        };
        let f = file as *mut EncFile;
        let real = unsafe { (file as *mut u8).add(real_offset()) } as *mut ffi::sqlite3_file;
        unsafe {
            (*f).base.pMethods = std::ptr::null();
            (*f).state = std::ptr::null_mut();
            (*f).real = real;
            (*real).pMethods = std::ptr::null();
        }
        let rc = unsafe { ((*base).xOpen.unwrap())(base, name, real, flags, out) };
        if rc != ffi::SQLITE_OK {
            return rc;
        }
        let real_file = Real(real);
        let read_only = flags & ffi::SQLITE_OPEN_READONLY != 0;
        let opened = if is_database(kind) {
            PageFile::open(&real_file, keys, kind).map(Encrypted::Page)
        } else {
            LogFile::open(&real_file, keys, kind, read_only).map(Encrypted::Log)
        };
        match opened {
            Ok(encrypted) => unsafe {
                (*f).state = Box::into_raw(Box::new(State {
                    file: encrypted,
                    read_only,
                }));
                (*f).base.pMethods = &METHODS;
                ffi::SQLITE_OK
            },
            Err(rc) => unsafe {
                ((*(*real).pMethods).xClose.unwrap())(real);
                rc
            },
        }
    })
}
unsafe extern "C" fn v_delete(
    vfs: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    sync: c_int,
) -> c_int {
    guarded(ffi::SQLITE_IOERR_DELETE, || {
        let b = base(vfs);
        unsafe { ((*b).xDelete.unwrap())(b, name, sync) }
    })
}
unsafe extern "C" fn v_access(
    vfs: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    flags: c_int,
    out: *mut c_int,
) -> c_int {
    guarded(ffi::SQLITE_IOERR_ACCESS, || {
        let b = base(vfs);
        unsafe { ((*b).xAccess.unwrap())(b, name, flags, out) }
    })
}
unsafe extern "C" fn v_full_pathname(
    vfs: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    n: c_int,
    out: *mut c_char,
) -> c_int {
    guarded(ffi::SQLITE_CANTOPEN, || {
        let b = base(vfs);
        unsafe { ((*b).xFullPathname.unwrap())(b, name, n, out) }
    })
}
unsafe extern "C" fn v_randomness(vfs: *mut ffi::sqlite3_vfs, n: c_int, out: *mut c_char) -> c_int {
    guarded(0, || {
        let b = base(vfs);
        unsafe { ((*b).xRandomness.unwrap())(b, n, out) }
    })
}
unsafe extern "C" fn v_sleep(vfs: *mut ffi::sqlite3_vfs, micros: c_int) -> c_int {
    guarded(0, || {
        let b = base(vfs);
        unsafe { ((*b).xSleep.unwrap())(b, micros) }
    })
}
unsafe extern "C" fn v_current_time(vfs: *mut ffi::sqlite3_vfs, out: *mut f64) -> c_int {
    guarded(ffi::SQLITE_ERROR, || {
        let b = base(vfs);
        unsafe { ((*b).xCurrentTime.unwrap())(b, out) }
    })
}
unsafe extern "C" fn v_last_error(vfs: *mut ffi::sqlite3_vfs, n: c_int, out: *mut c_char) -> c_int {
    guarded(0, || {
        let b = base(vfs);
        unsafe { ((*b).xGetLastError.unwrap())(b, n, out) }
    })
}
unsafe extern "C" fn v_current_time_i64(
    vfs: *mut ffi::sqlite3_vfs,
    out: *mut ffi::sqlite3_int64,
) -> c_int {
    guarded(ffi::SQLITE_ERROR, || {
        let b = base(vfs);
        unsafe {
            match (*b).xCurrentTimeInt64 {
                Some(f) => f(b, out),
                None => ffi::SQLITE_ERROR,
            }
        }
    })
}

static INSTALL: Once = Once::new();
static mut INSTALLED: c_int = ffi::SQLITE_ERROR;

/// Register the VFS (not as default) once per process.
fn install() -> Result<(), String> {
    INSTALL.call_once(|| unsafe {
        if ffi::sqlite3_initialize() != ffi::SQLITE_OK {
            return;
        }
        let base = ffi::sqlite3_vfs_find(std::ptr::null());
        if base.is_null() {
            return;
        }
        let name = Box::leak(format!("{NAME}\0").into_boxed_str());
        let vfs = Box::leak(Box::new(ffi::sqlite3_vfs {
            iVersion: 2,
            szOsFile: (real_offset() + (*base).szOsFile as usize) as c_int,
            mxPathname: (*base).mxPathname,
            pNext: std::ptr::null_mut(),
            zName: name.as_ptr() as *const c_char,
            pAppData: base as *mut c_void,
            xOpen: Some(v_open),
            xDelete: Some(v_delete),
            xAccess: Some(v_access),
            xFullPathname: Some(v_full_pathname),
            xDlOpen: None,
            xDlError: None,
            xDlSym: None,
            xDlClose: None,
            xRandomness: Some(v_randomness),
            xSleep: Some(v_sleep),
            xCurrentTime: Some(v_current_time),
            xGetLastError: Some(v_last_error),
            xCurrentTimeInt64: Some(v_current_time_i64),
            xSetSystemCall: None,
            xGetSystemCall: None,
            xNextSystemCall: None,
        }));
        INSTALLED = ffi::sqlite3_vfs_register(vfs, 0);
    });
    if unsafe { INSTALLED } == ffi::SQLITE_OK {
        Ok(())
    } else {
        Err("RUNTIME_UNAVAILABLE".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn header_admission_detects_wrong_keys_and_tampering() {
        let keys = Keys::new(&[7u8; 32]).unwrap();
        let (header, key) = keys.header(1).unwrap();
        assert_eq!(keys.admit(1, &header).unwrap(), key);
        assert!(matches!(
            Keys::new(&[8u8; 32]).unwrap().admit(1, &header),
            Err(AdmitError::Mismatch)
        ));
        assert!(matches!(keys.admit(2, &header), Err(AdmitError::Io)));
        let mut tampered = header;
        tampered[SALT_AT] ^= 1;
        assert!(matches!(
            keys.admit(1, &tampered),
            Err(AdmitError::Mismatch)
        ));
    }
    #[test]
    fn a_panicking_callback_fails_its_operation() {
        assert_eq!(
            guarded(ffi::SQLITE_IOERR_READ, || panic!("test panic")),
            ffi::SQLITE_IOERR_READ
        );
        assert_eq!(
            guarded(ffi::SQLITE_IOERR_READ, || ffi::SQLITE_OK),
            ffi::SQLITE_OK
        );
    }
    /// A detached voting driver may still hold its database when the wallet closes
    /// (#350): from then on it can neither read nor write, and no plaintext journal can
    /// be opened beside it.
    #[test]
    fn forgotten_keys_fail_open_files_and_fence_new_ones() {
        let dir = std::env::temp_dir().join(format!("zakura-vfs-revoke-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = std::fs::canonicalize(&dir).unwrap();
        register(&dir, Keys::new(&[5u8; 32]).unwrap()).unwrap();
        let path = dir.join("voting.db");
        let flags =
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_CREATE;
        let open = || rusqlite::Connection::open_with_flags_and_vfs(&path, flags, NAME);
        let conn = open().unwrap();
        conn.execute_batch("CREATE TABLE t(x); INSERT INTO t VALUES (1);")
            .unwrap();
        forget(&dir);
        assert!(conn.execute_batch("INSERT INTO t VALUES (2);").is_err());
        assert!(
            conn.query_row("SELECT count(*) FROM t", [], |r| r.get::<_, i64>(0))
                .is_err()
        );
        // Nothing reached the disk in plaintext.
        let header = |name: &str| {
            std::fs::read(dir.join(name))
                .ok()
                .map(|b| b[..8.min(b.len())].to_vec())
        };
        assert_eq!(header("voting.db"), Some(MAGIC.to_vec()));
        assert!(header("voting.db-journal").is_none_or(|h| h.is_empty() || h == MAGIC));
        // While it holds the revoked keys, the database and its journal cannot be opened.
        assert!(fenced(&dir));
        assert!(
            open()
                .and_then(|c| c.execute_batch("SELECT * FROM t"))
                .is_err()
        );
        drop(conn);
        assert!(!fenced(&dir));
        // Registered again (the wallet reopened), the database is whole.
        register(&dir, Keys::new(&[5u8; 32]).unwrap()).unwrap();
        let conn = open().unwrap();
        let rows: i64 = conn
            .query_row("SELECT count(*) FROM t", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 1);
        drop(conn);
        forget(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn seal_round_trips_and_binds_aad() {
        let key = [3u8; 32];
        let sealed = seal(&key, b"page", &5u64.to_le_bytes()).unwrap();
        assert_eq!(
            open_sealed(&key, &sealed, &5u64.to_le_bytes())
                .unwrap()
                .as_slice(),
            b"page"
        );
        assert!(open_sealed(&key, &sealed, &6u64.to_le_bytes()).is_none());
    }
}
