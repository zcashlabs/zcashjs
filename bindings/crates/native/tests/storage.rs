//! Native storage through the public call path: ownership, encryption admission,
//! tamper detection and reopen.
use zcashjs_bindings_native::ffi;
use zcashjs_bindings_native::wire::{self, Value};

const PARAMS: &str = r#"{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}"#;

fn args(values: &[Value]) -> Vec<u8> {
    let mut out = Vec::new();
    for value in values {
        wire::encode_value(&mut out, value);
    }
    out
}
fn outcome(bytes: Vec<u8>) -> Result<Value, (u8, String)> {
    let mut decoded = wire::decode_args(&bytes[1..]).expect("result encoding");
    let value = decoded.remove(0);
    match (bytes[0], value) {
        (0, v) => Ok(v),
        (status, Value::Str(s)) => Err((status, s)),
        (status, other) => Err((status, format!("{other:?}"))),
    }
}
fn open(runtime: u64, dir: &std::path::Path, key: Option<[u8; 32]>) -> Result<u32, String> {
    let key = key.map_or(Value::None, |k| Value::Bytes(k.to_vec()));
    let request = args(&[
        Value::Str(dir.to_str().unwrap().into()),
        Value::Str("zcash-js-network/1".into()),
        Value::Bytes(PARAMS.as_bytes().to_vec()),
        Value::Bytes(vec![3; 32]),
        key,
    ]);
    match outcome(zcashjs_bindings_native::call(
        runtime,
        "storage_initialize_native",
        &request,
    )) {
        Ok(Value::U32(generation)) => Ok(generation),
        Ok(other) => panic!("unexpected {other:?}"),
        Err((_, code)) => Err(code),
    }
}
fn close(runtime: u64, generation: u32) {
    outcome(zcashjs_bindings_native::call(
        runtime,
        "storage_close",
        &args(&[Value::U32(generation)]),
    ))
    .expect("close");
}
fn scratch(name: &str) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!("zakura-native-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    root
}

/// App data directories reach the wallet through symlinked ancestors on devices
/// (Android `/data/user/0` -> `/data/data`, iOS `/var` -> `/private/var`). SQLite
/// resolves them before opening, so the wallet must still be encrypted and reopen.
#[test]
fn encrypted_storage_under_symlinked_ancestor() {
    let root = scratch("symlinked");
    std::fs::create_dir_all(root.join("data")).unwrap();
    std::os::unix::fs::symlink(root.join("data"), root.join("user")).unwrap();
    let dir = root.join("user").join("wallet");
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let key = [7u8; 32];
    let first = open(runtime, &dir, Some(key)).unwrap();
    close(runtime, first);
    let header = std::fs::read(root.join("data/wallet/wallet.db")).unwrap();
    assert_eq!(
        &header[..8],
        b"ZJSWENC1",
        "wallet under a symlinked ancestor was written unencrypted"
    );
    let again = open(runtime, &dir, Some(key)).unwrap();
    close(runtime, again);
    assert_eq!(
        open(runtime, &dir, Some([8u8; 32])),
        Err("STORAGE_KEY_MISMATCH".into())
    );
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn encrypted_storage_admission_ownership_and_reopen() {
    let root = scratch("admission");
    let dir = root.join("wallet");
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let key = [7u8; 32];
    let first = open(runtime, &dir, Some(key)).unwrap();
    assert_eq!(open(runtime, &dir, Some(key)), Err("STORAGE_BUSY".into()));
    // A second runtime (another JS runtime or process) cannot take ownership either.
    let other = zcashjs_bindings_native::runtime_create().unwrap();
    assert_eq!(open(other, &dir, Some(key)), Err("STORAGE_BUSY".into()));
    close(runtime, first);
    assert_eq!(
        open(runtime, &dir, Some([8u8; 32])),
        Err("STORAGE_KEY_MISMATCH".into())
    );
    assert_eq!(
        open(runtime, &dir, None),
        Err("STORAGE_KEY_MISMATCH".into())
    );
    let header = std::fs::read(dir.join("wallet.db")).unwrap();
    assert_eq!(&header[..8], b"ZJSWENC1");
    assert!(
        !header.windows(16).any(|w| w == b"SQLite format 3\0"),
        "plaintext SQLite header on disk"
    );
    let again = open(other, &dir, Some(key)).unwrap();
    close(other, again);
    // A plaintext wallet refuses a key.
    let plain = root.join("plain");
    let generation = open(runtime, &plain, None).unwrap();
    close(runtime, generation);
    assert_eq!(
        open(runtime, &plain, Some(key)),
        Err("STORAGE_KEY_MISMATCH".into())
    );
    zcashjs_bindings_native::runtime_destroy(runtime);
    zcashjs_bindings_native::runtime_destroy(other);
    std::fs::remove_dir_all(&root).unwrap();
}

/// Start a call through the C ABI's completion callback and drop its result.
fn discard(runtime: u64, name: &str, args: &[u8]) {
    unsafe extern "C" fn free(_: *mut std::ffi::c_void, result: ffi::ZbBuffer) {
        unsafe { ffi::zb_buffer_free(result) }
    }
    let (ptr, len) = (args.as_ptr(), args.len());
    unsafe {
        ffi::zb_call_start_cb(
            runtime,
            name.as_ptr(),
            name.len(),
            ptr,
            len,
            Some(free),
            std::ptr::null_mut(),
        )
    };
}

/// A JS reload destroys the old runtime while its calls may still be running: the
/// reloaded app's new runtime must reopen the wallet, not fail with STORAGE_BUSY,
/// once the old one has finished them (#279).
#[test]
fn reopen_after_destroy_with_calls_in_flight() {
    let root = scratch("reload");
    let dir = root.join("wallet");
    let key = [5u8; 32];
    for _ in 0..3 {
        let old = zcashjs_bindings_native::runtime_create().unwrap();
        let generation = open(old, &dir, Some(key)).unwrap();
        // Keep the old owner thread busy past its destruction.
        let binding = args(&[Value::U32(generation)]);
        for _ in 0..1000 {
            discard(old, "storage_binding", &binding);
        }
        zcashjs_bindings_native::runtime_destroy(old);
        let new = zcashjs_bindings_native::runtime_create().unwrap();
        let again = open(new, &dir, Some(key)).expect("reopen after destroy");
        // And the wallet is owned again: a third runtime is refused.
        let other = zcashjs_bindings_native::runtime_create().unwrap();
        assert_eq!(open(other, &dir, Some(key)), Err("STORAGE_BUSY".into()));
        close(new, again);
        zcashjs_bindings_native::runtime_destroy(new);
        zcashjs_bindings_native::runtime_destroy(other);
    }
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn tampered_ciphertext_never_opens_as_data() {
    let root = scratch("tamper");
    let dir = root.join("wallet");
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let key = [9u8; 32];
    let generation = open(runtime, &dir, Some(key)).unwrap();
    close(runtime, generation);
    let path = dir.join("wallet.db");
    let mut bytes = std::fs::read(&path).unwrap();
    // Flip one ciphertext byte inside the first block (after the 64-byte header + nonce).
    bytes[64 + 12 + 100] ^= 1;
    std::fs::write(&path, &bytes).unwrap();
    let reopened = open(runtime, &dir, Some(key));
    assert!(reopened.is_err(), "tampered database opened: {reopened:?}");
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn directories_must_be_private_and_absolute() {
    let root = scratch("paths");
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    assert_eq!(
        open(runtime, std::path::Path::new("relative/wallet"), None),
        Err("INVALID_ARGUMENT".into())
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let shared = root.join("shared");
        std::fs::create_dir(&shared).unwrap();
        std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o755)).unwrap();
        let unsafe_directory = Err("STORAGE_DIRECTORY_UNSAFE".to_string());
        assert_eq!(open(runtime, &shared, None), unsafe_directory);
        // Group or world write as much as read, and a symlink to a private directory.
        std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o722)).unwrap();
        assert_eq!(open(runtime, &shared, None), unsafe_directory);
        std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o700)).unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&shared, &link).unwrap();
        assert_eq!(open(runtime, &link, None), unsafe_directory);
        // The SDK's own directory, created 0700, opens.
        let generation = open(runtime, &root.join("created"), None).unwrap();
        close(runtime, generation);
    }
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

/// The wallet never uses WAL; a planted `-wal` or `-shm` file is refused before SQLite
/// can read it (RUSTSEC-2026-0459, zcashlabs/zcashjs#90), plaintext or encrypted.
#[test]
fn planted_wal_files_are_refused() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    for (key, name) in [
        (None, "wallet.db-wal"),
        (None, "wallet.db-shm"),
        (Some([4u8; 32]), "wallet.db-wal"),
    ] {
        let root = scratch(&format!(
            "planted-{}-{}",
            name.replace('.', "-"),
            key.is_some()
        ));
        let dir = root.join("wallet");
        let generation = open(runtime, &dir, key).expect("fresh wallet opens");
        close(runtime, generation);
        std::fs::write(dir.join(name), b"planted").unwrap();
        assert_eq!(
            open(runtime, &dir, key),
            Err("STORAGE_ERROR".into()),
            "{name}"
        );
        std::fs::remove_file(dir.join(name)).unwrap();
        let generation = open(runtime, &dir, key).expect("reopens once removed");
        close(runtime, generation);
        std::fs::remove_dir_all(&root).unwrap();
    }
    zcashjs_bindings_native::runtime_destroy(runtime);
}

/// #11: real damaged storage, not injected failures. Each open fails with a public
/// storage code and leaves the files as they were, and the wallet opens again once the
/// damage is undone; the owner lock is released after every failure.
#[test]
fn damaged_wallet_files_fail_closed_and_recover() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let root = scratch("damaged");
    let dir = root.join("wallet");
    let generation = open(runtime, &dir, None).expect("fresh wallet opens");
    close(runtime, generation);
    let original = std::fs::read(dir.join("wallet.db")).unwrap();
    let mut codes = Vec::new();
    type Damage = Box<dyn Fn(&std::path::Path)>;
    let damage: [(&str, Damage); 3] = [
        (
            "truncated",
            Box::new(|db| std::fs::write(db, &std::fs::read(db).unwrap()[..1000]).unwrap()),
        ),
        (
            "garbage",
            Box::new(|db| std::fs::write(db, vec![0x5au8; 8192]).unwrap()),
        ),
        (
            "future-migration",
            Box::new(|db| {
                let conn = rusqlite::Connection::open(db).unwrap();
                conn.execute(
                    "INSERT INTO schemer_migrations(id) VALUES (?1)",
                    [[0xffu8; 16].as_slice()],
                )
                .unwrap();
            }),
        ),
    ];
    for (kind, apply) in &damage {
        apply(&dir.join("wallet.db"));
        let damaged = std::fs::read(dir.join("wallet.db")).unwrap();
        let code = open(runtime, &dir, None).expect_err(kind);
        assert_eq!(
            std::fs::read(dir.join("wallet.db")).unwrap(),
            damaged,
            "{kind}: a failed open must not rewrite the file"
        );
        codes.push((*kind, code));
        std::fs::write(dir.join("wallet.db"), &original).unwrap();
        let _ = std::fs::remove_file(dir.join("wallet.db-journal"));
        let generation = open(runtime, &dir, None)
            .unwrap_or_else(|e| panic!("{kind}: reopen after repair: {e}"));
        close(runtime, generation);
    }
    // Damage reports STORAGE_ERROR (restore or rebuild); only a newer schema reports
    // SCHEMA_MISMATCH, which the SDK surfaces as MIGRATION_REQUIRED (#97).
    assert_eq!(
        codes,
        [
            ("truncated", "STORAGE_ERROR".to_string()),
            ("garbage", "STORAGE_ERROR".to_string()),
            ("future-migration", "SCHEMA_MISMATCH".to_string())
        ]
    );
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

/// #99: every connection to an encrypted database sees its current size. A second
/// connection opened before the file grew must read what the first one wrote, not
/// stop at the size it saw when it opened.
#[test]
fn encrypted_connections_see_each_others_growth() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let root = scratch("growth");
    let dir = root.join("wallet");
    let generation = open(runtime, &dir, Some([9u8; 32])).expect("encrypted wallet opens");
    let db = std::fs::canonicalize(&dir).unwrap().join("wallet.db");
    let flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let writer = rusqlite::Connection::open_with_flags_and_vfs(&db, flags, "zakura-enc").unwrap();
    let reader = rusqlite::Connection::open_with_flags_and_vfs(&db, flags, "zakura-enc").unwrap();
    writer
        .execute_batch("CREATE TABLE growth(id INTEGER PRIMARY KEY, body BLOB)")
        .unwrap();
    let count = |c: &rusqlite::Connection| {
        c.query_row("SELECT count(*) FROM growth", [], |r| r.get::<_, i64>(0))
    };
    assert_eq!(count(&reader).unwrap(), 0);
    for i in 0..200 {
        writer
            .execute(
                "INSERT INTO growth(body) VALUES (?1)",
                [vec![i as u8; 3000]],
            )
            .unwrap();
    }
    assert_eq!(count(&reader).expect("reader sees the grown file"), 200);
    let total: i64 = reader
        .query_row("SELECT sum(length(body)) FROM growth", [], |r| r.get(0))
        .unwrap();
    assert_eq!(total, 200 * 3000);
    drop((writer, reader));
    close(runtime, generation);
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

/// #120: a journal whose header was never synced (still zeros after a power loss) is
/// treated as empty. A damaged header fails closed and is kept: truncating it could drop
/// a rollback. Only a valid magic with a failing check is a wrong key.
#[test]
fn unsynced_journal_header_is_empty_not_a_wrong_key() {
    let root = scratch("unsynced-journal");
    let dir = root.join("wallet");
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let key = [9u8; 32];
    close(runtime, open(runtime, &dir, Some(key)).unwrap());
    let garbage: Vec<u8> = (0..200u32).map(|i| (i * 7 + 1) as u8).collect();
    std::fs::write(dir.join("wallet.db-journal"), &garbage).unwrap();
    assert_eq!(open(runtime, &dir, Some(key)), Err("STORAGE_ERROR".into()));
    assert_eq!(
        std::fs::read(dir.join("wallet.db-journal")).unwrap(),
        garbage,
        "damage is kept"
    );
    for junk in [vec![0u8; 4096], vec![0u8; 64]] {
        std::fs::write(dir.join("wallet.db-journal"), &junk).unwrap();
        let generation = open(runtime, &dir, Some(key))
            .unwrap_or_else(|e| panic!("unsynced journal of {} bytes: {e}", junk.len()));
        close(runtime, generation);
        assert_eq!(
            std::fs::metadata(dir.join("wallet.db-journal"))
                .map(|m| m.len())
                .unwrap_or(0),
            0,
            "the unsynced header is discarded"
        );
    }
    assert_eq!(
        open(runtime, &dir, Some([8u8; 32])),
        Err("STORAGE_KEY_MISMATCH".into())
    );
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

/// #88: the native engine carries Enhance PIR (it has the clock the client needs) and its
/// phases refuse to run out of order.
#[test]
fn enhance_pir_calls_are_reachable_on_an_open_wallet() {
    let root = scratch("enhance-pir");
    let dir = root.join("wallet");
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let generation = open(runtime, &dir, None).unwrap();
    let pir = |operation: &str, input: &str| {
        outcome(zcashjs_bindings_native::call(
            runtime,
            "pir_call",
            &args(&[
                Value::U32(generation),
                Value::Str(operation.into()),
                Value::Str(input.into()),
            ]),
        ))
    };
    assert!(
        matches!(pir("pir_enhance_mode", r#"{"private":true}"#), Ok(Value::Str(s)) if s == "null")
    );
    assert_eq!(
        pir("pir_enhance_accept", "{}").unwrap_err().1,
        "OPERATION_NOT_FOUND"
    );
    assert_eq!(
        pir("pir_enhance_mode", r#"{"private":1}"#).unwrap_err().1,
        "INVALID_ARGUMENT"
    );
    close(runtime, generation);
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}
