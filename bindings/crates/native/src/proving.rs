//! Proving parameters loaded and verified natively, referenced by a short token.
//!
//! Passing ~50 MB of Sapling parameters through JS on every proof is wasteful on
//! mobile. `proving_load(path, sha256, length)` reads and verifies a file once and
//! returns a token; proving calls accept either the raw bytes or that token.
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::sync::{Arc, Mutex};

const MAGIC: &[u8; 8] = b"ZBPARAM1";
/// Loaded parameter files by SHA-256, shared by every runtime.
type ParamCache = Mutex<Option<HashMap<[u8; 32], Arc<Vec<u8>>>>>;
static CACHE: ParamCache = Mutex::new(None);
const MAX_LENGTH: u64 = 256 * 1024 * 1024;

pub enum Params<'a> {
    Borrowed(&'a [u8]),
    Shared(Arc<Vec<u8>>),
}
impl std::ops::Deref for Params<'_> {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Params::Borrowed(b) => b,
            Params::Shared(s) => s,
        }
    }
}

/// Resolve proving-parameter argument bytes: a token from `load`, or the bytes themselves.
pub fn resolve(bytes: &[u8]) -> Result<Params<'_>, String> {
    if bytes.len() == 40 && &bytes[..8] == MAGIC {
        let digest: [u8; 32] = bytes[8..].try_into().unwrap();
        let cache = CACHE.lock().map_err(|_| "DOMAIN_INVALID")?;
        return cache
            .as_ref()
            .and_then(|c| c.get(&digest).cloned())
            .map(Params::Shared)
            .ok_or_else(|| "PROVING_MATERIAL_REQUIRED".into());
    }
    Ok(Params::Borrowed(bytes))
}

fn decode_hex(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(hex.get(2 * i..2 * i + 2)?, 16).ok()?;
    }
    Some(out)
}

/// Read `path`, require exact `length` and `sha256` (lowercase hex), cache, return token.
pub fn load(path: &str, sha256: &str, length: u32) -> Result<Vec<u8>, String> {
    let expected = decode_hex(sha256).ok_or("INVALID_ARGUMENT")?;
    if u64::from(length) > MAX_LENGTH {
        return Err("RESOURCE_LIMIT".into());
    }
    let mut token = MAGIC.to_vec();
    token.extend_from_slice(&expected);
    if CACHE
        .lock()
        .map_err(|_| "DOMAIN_INVALID")?
        .as_ref()
        .is_some_and(|c| c.contains_key(&expected))
    {
        return Ok(token);
    }
    let file = std::fs::File::open(parameter_path(path)?).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "ASSET_UNAVAILABLE"
        } else {
            "ASSET_INTEGRITY"
        }
    })?;
    let mut bytes = Vec::with_capacity(length as usize);
    // Read one byte past the expected length to detect oversized files.
    file.take(u64::from(length) + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "ASSET_INTEGRITY")?;
    if bytes.len() != length as usize || Sha256::digest(&bytes).as_slice() != expected {
        return Err("ASSET_INTEGRITY".into());
    }
    CACHE
        .lock()
        .map_err(|_| "DOMAIN_INVALID")?
        .get_or_insert_with(HashMap::new)
        .insert(expected, Arc::new(bytes));
    Ok(token)
}

/// SHA-256 of a file, streamed (download verification without loading into JS).
pub fn file_sha256(path: &str) -> Result<String, String> {
    let mut file = std::fs::File::open(parameter_path(path)?).map_err(|_| "ASSET_UNAVAILABLE")?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buffer).map_err(|_| "ASSET_INTEGRITY")?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

pub fn unload_all() {
    if let Ok(mut c) = CACHE.lock() {
        c.take();
    }
}

/// Parameter-file operations for the SDK's download helper (React Native has no JS
/// filesystem). Restricted to absolute paths of `*.params` / `*.params.part` files, with
/// no `..` component.
fn parameter_path(path: &str) -> Result<&std::path::Path, String> {
    let p = std::path::Path::new(path);
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("INVALID_ARGUMENT")?;
    if !p.is_absolute()
        || path.contains('\0')
        || p.components().any(|c| c == std::path::Component::ParentDir)
        || !(name.ends_with(".params") || name.ends_with(".params.part"))
    {
        return Err("INVALID_ARGUMENT".into());
    }
    Ok(p)
}

/// A download's `.part` file is synced each time it reaches a multiple of this length,
/// before any byte past it is written (#376).
const SYNC_EVERY: u64 = 4 << 20;
#[cfg(test)]
static SYNCS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn is_part(path: &std::path::Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".params.part"))
}

/// The length of a `.part` file's prefix that is on disk: up to the last [`SYNC_EVERY`]
/// boundary it reaches, which `file_append` synced before writing past it. Bytes after
/// that may be lost or garbage after a power loss or OS crash, even though the file's
/// length counts them. (Only a crash between the write that reaches a boundary and its
/// sync leaves an unsynced boundary; the final hash still catches that.)
fn durable_length(length: u64) -> u64 {
    length - length % SYNC_EVERY
}

pub fn file_append(path: &str, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let p = parameter_path(path)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "STORAGE_ERROR")?;
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(p)
        .map_err(|_| "STORAGE_ERROR")?;
    let mut length = file.metadata().map_err(|_| "STORAGE_ERROR")?.len();
    let mut rest = bytes;
    while !rest.is_empty() {
        // Up to the next boundary, then sync, so the bytes before a boundary are on disk
        // before any byte past it is written: `durable_length` relies on it on resume.
        let room = SYNC_EVERY - length % SYNC_EVERY;
        let n = rest.len().min(usize::try_from(room).unwrap_or(usize::MAX));
        file.write_all(&rest[..n]).map_err(|_| "STORAGE_ERROR")?;
        length += n as u64;
        rest = &rest[n..];
        if length % SYNC_EVERY == 0 {
            file.sync_data().map_err(|_| "STORAGE_ERROR")?;
            #[cfg(test)]
            SYNCS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }
    Ok(())
}

/// A file's length, or None if it does not exist. For a download's `.part` file, which
/// the SDK resumes from its length, this is the prefix known to be on disk: the rest,
/// written after the last sync and possibly lost or garbled by a crash, is cut off first,
/// so a resumed download continues from bytes that are intact (#376).
pub fn file_size(path: &str) -> Result<Option<u32>, String> {
    let p = parameter_path(path)?;
    let length = match std::fs::metadata(p) {
        Ok(meta) => meta.len(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("STORAGE_ERROR".into()),
    };
    let length = if is_part(p) && durable_length(length) != length {
        let durable = durable_length(length);
        std::fs::OpenOptions::new()
            .write(true)
            .open(p)
            .and_then(|f| f.set_len(durable).and_then(|()| f.sync_all()))
            .map_err(|_| "STORAGE_ERROR")?;
        durable
    } else {
        length
    };
    Ok(Some(u32::try_from(length).map_err(|_| "RESOURCE_LIMIT")?))
}
pub fn file_remove(path: &str) -> Result<(), String> {
    match std::fs::remove_file(parameter_path(path)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("STORAGE_ERROR".into()),
    }
}
/// Durably move a completed download into place.
pub fn file_commit(from: &str, to: &str) -> Result<(), String> {
    let (from, to) = (parameter_path(from)?, parameter_path(to)?);
    std::fs::File::open(from)
        .and_then(|f| f.sync_all())
        .map_err(|_| "STORAGE_ERROR")?;
    std::fs::rename(from, to).map_err(|_| "STORAGE_ERROR")?;
    if let Some(parent) = to.parent() {
        let _ = std::fs::File::open(parent).and_then(|d| d.sync_all());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::{start, wait};
    use crate::wire::{self, Args, Value};
    use std::sync::atomic::Ordering;

    /// A call through the same path the SDK takes: runtime 0, the file worker, dispatch.
    fn call(name: &str, values: Vec<Value>) -> Vec<u8> {
        wait(start(0, name.into(), Args(values)))
    }
    fn size(path: &str) -> Vec<u8> {
        call("file_size", vec![Value::Str(path.into())])
    }
    fn append(path: &str, bytes: &[u8]) {
        let appended = call(
            "file_append",
            vec![Value::Str(path.into()), Value::Bytes(bytes.to_vec())],
        );
        assert_eq!(appended, wire::ok(Value::None));
    }

    /// A download's `.part` is synced at each 4 MiB boundary before anything past it is
    /// written, and resuming (its size) drops whatever follows the last boundary, which a
    /// crash may have lost or garbled, so the download resumes from intact bytes (#376).
    #[test]
    fn a_partial_download_resumes_from_bytes_on_disk() {
        let root = std::env::temp_dir().join(format!("zakura-part-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let part = root.join("sapling-spend.params.part");
        let part = part.to_str().unwrap();
        let mib = 1 << 20;
        let data: Vec<u8> = (0..10 * mib).map(|i| (i * 7 % 251) as u8).collect();

        // Chunks that end short of, exactly on and past the 4 and 8 MiB boundaries.
        let before = SYNCS.load(Ordering::Relaxed);
        let mut at = 0;
        for chunk in [mib, 3 * mib - 1, 2, 4 * mib - 1, mib / 2] {
            append(part, &data[at..at + chunk]);
            at += chunk;
            if at < 4 * mib {
                assert_eq!(SYNCS.load(Ordering::Relaxed), before, "{at}");
            }
        }
        assert_eq!(at, 8 * mib + mib / 2);
        assert_eq!(
            SYNCS.load(Ordering::Relaxed) - before,
            2,
            "synced at 4 and 8 MiB"
        );
        assert_eq!(std::fs::read(part).unwrap(), &data[..at]);

        // Resume: the size is the synced prefix, and the file is cut to it.
        assert_eq!(size(part), wire::ok(Value::U32(8 * mib as u32)));
        assert_eq!(std::fs::read(part).unwrap(), &data[..8 * mib]);
        // Asking again (a resume that failed before writing) keeps it.
        assert_eq!(size(part), wire::ok(Value::U32(8 * mib as u32)));
        // A tail a crash left behind (garbage the file's length counts) goes the same way.
        {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new().append(true).open(part).unwrap();
            file.write_all(&[0xee; 4096]).unwrap();
        }
        assert_eq!(size(part), wire::ok(Value::U32(8 * mib as u32)));
        assert_eq!(std::fs::read(part).unwrap(), &data[..8 * mib]);

        // The resumed download completes to exactly the expected bytes.
        append(part, &data[8 * mib..]);
        let digest: String = Sha256::digest(&data)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(
            call("file_sha256", vec![Value::Str(part.into())]),
            wire::ok(Value::Str(digest))
        );

        // A finished `.params` file reports its whole length and is never cut.
        let done = root.join("sapling-spend.params");
        let done = done.to_str().unwrap();
        assert_eq!(
            call(
                "file_commit",
                vec![Value::Str(part.into()), Value::Str(done.into())]
            ),
            wire::ok(Value::None)
        );
        assert_eq!(size(done), wire::ok(Value::U32(10 * mib as u32)));
        assert_eq!(std::fs::read(done).unwrap().len(), 10 * mib);
        assert_eq!(size(part), wire::ok(Value::None));
        // A short `.part` (under one boundary) resumes from the start.
        append(part, &data[..1000]);
        assert_eq!(size(part), wire::ok(Value::U32(0)));
        assert_eq!(std::fs::read(part).unwrap().len(), 0);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn parameter_paths_have_no_parent_components() {
        assert!(parameter_path("/data/app/params/sapling-spend.params").is_ok());
        for path in [
            "/data/app/../other/sapling-spend.params",
            "/data/app/params/../sapling-spend.params.part",
            "relative/sapling-spend.params",
            "/data/app/params/notes.txt",
        ] {
            assert_eq!(
                parameter_path(path).err().as_deref(),
                Some("INVALID_ARGUMENT"),
                "{path}"
            );
        }
    }
}
