//! Voting through the native call path (the one React Native uses), on a
//! runtime's owner thread, against Valar's staging config and round.
use zcashjs_bindings_native::wire::{self, Value};

const STATIC: &[u8] = include_bytes!("../../voting/tests/fixtures/stage-static-voting-config.json");
const DYNAMIC: &[u8] =
    include_bytes!("../../voting/tests/fixtures/stage-dynamic-voting-config.json");
const ROUND: &[u8] = include_bytes!("../../voting/tests/fixtures/stage-round.json");
const SOURCE: &str = "https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f";
const ROUND_ID: &str = "feb05137d34830ee7af826965b187bab1ee427f1db7af99df9bfade66331a72d";

fn call(runtime: u64, name: &str, values: &[Value]) -> Result<Value, String> {
    let mut args = Vec::new();
    for value in values {
        wire::encode_value(&mut args, value);
    }
    let bytes = zcashjs_bindings_native::call(runtime, name, &args);
    let mut decoded = wire::decode_args(&bytes[1..]).expect("result encoding");
    match (bytes[0], decoded.remove(0)) {
        (0, value) => Ok(value),
        (_, Value::Str(code)) => Err(code),
        (_, other) => Err(format!("{other:?}")),
    }
}
fn s(text: &str) -> Value {
    Value::Str(text.into())
}
fn b(bytes: &[u8]) -> Value {
    Value::Bytes(bytes.to_vec())
}
/// Polls the driver on `channel` until it ends, as JavaScript does (#296).
fn finish(channel: &str) -> Value {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
    loop {
        match call(0, "voting_advance_result", &[s(channel)]).unwrap() {
            Value::None => {
                assert!(
                    std::time::Instant::now() < deadline,
                    "the driver never ended"
                );
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            report => return report,
        }
    }
}
fn json(value: Value) -> serde_json::Value {
    match value {
        Value::Str(text) => serde_json::from_str(&text).unwrap(),
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_round_is_resolved_registered_balloted_and_driven_through_the_native_runtime() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let config = json(
        call(
            runtime,
            "voting_config_resolve",
            &[s(SOURCE), b(STATIC), b(DYNAMIC), Value::None],
        )
        .unwrap(),
    );
    assert!(
        config["authenticated_rounds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["round_id"] == ROUND_ID)
    );
    let round = json(
        call(
            runtime,
            "voting_round_trusted",
            &[s(SOURCE), b(STATIC), b(DYNAMIC), s(ROUND_ID), b(ROUND)],
        )
        .unwrap(),
    );
    let proposals: Vec<u64> = round["proposals"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_u64().unwrap())
        .collect();
    assert!(!proposals.is_empty());
    // The hotkey comes back as bytes, the secret then the address, never as text (#348),
    // on any runtime: it needs no wallet.
    let hotkey = match call(runtime, "voting_hotkey_generate", &[s("testnet")]).unwrap() {
        Value::Bytes(bytes) => bytes,
        other => panic!("{other:?}"),
    };
    assert_eq!(hotkey.len(), 64 + 43);
    assert!(matches!(
        call(0, "voting_hotkey_generate", &[s("testnet")]).unwrap(),
        Value::Bytes(other) if other.len() == 107 && other != hotkey
    ));

    let root = std::env::temp_dir().join(format!("zcashjs-native-voting-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let database = match call(
        runtime,
        "voting_open",
        &[
            s(root.join("voting.db").to_str().unwrap()),
            s("wallet-1"),
            Value::None,
        ],
    )
    .unwrap()
    {
        Value::U32(handle) => handle,
        other => panic!("{other:?}"),
    };
    let round_args = |last: Value| {
        vec![
            Value::U32(database),
            s("testnet"),
            s(SOURCE),
            b(STATIC),
            b(DYNAMIC),
            s(ROUND_ID),
            b(ROUND),
            last,
        ]
    };
    call(
        runtime,
        "voting_round_ensure",
        &round_args(s("staging round")),
    )
    .unwrap();
    let choices: Vec<serde_json::Value> = proposals
        .iter()
        .map(|id| serde_json::json!({"proposalId": id, "option": 0}))
        .collect();
    call(
        runtime,
        "voting_ballot",
        &round_args(s(&serde_json::to_string(&choices).unwrap())),
    )
    .unwrap();
    // The driver runs on the owner thread; meanwhile "JavaScript" polls for
    // host requests on runtime 0, which must answer without waiting for it.
    let polling = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let poller = {
        let polling = std::sync::Arc::clone(&polling);
        std::thread::spawn(move || {
            let mut polls = 0u32;
            while polling.load(std::sync::atomic::Ordering::SeqCst) {
                assert!(
                    matches!(
                        call(0, "voting_host_next", &[s("native-test")]).unwrap(),
                        Value::None
                    ),
                    "a fresh round requests nothing"
                );
                polls += 1;
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            polls
        })
    };
    // The hotkey secret travels as bytes, before the context; never as text in it (#300).
    let secret = hotkey[..64].to_vec();
    let advance_args = |context: &str| {
        let mut args = round_args(s(context));
        args.insert(7, b(&secret));
        args
    };
    assert_eq!(
        call(
            runtime,
            "voting_advance",
            &advance_args(&format!(
                r#"{{"channel":"native-test","hotkeySecret":"{}"}}"#,
                hex::encode(&secret)
            )),
        )
        .unwrap_err(),
        "INVALID_ARGUMENT"
    );
    // The driver starts on its own thread (#296); its report is polled on runtime 0.
    assert!(matches!(
        call(
            runtime,
            "voting_advance",
            &advance_args(r#"{"channel":"native-test"}"#),
        )
        .unwrap(),
        Value::None
    ));
    let report = json(finish("native-test"));
    polling.store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(poller.join().unwrap() > 0);
    assert_eq!(
        report["quiescence"]["kind"], "needs_bundle_setup",
        "{report}"
    );
    // The same run with the engine's own HTTP (#346), waited on instead of polled: the
    // wait ends when the driver does, and its report is there to take.
    for bad in [
        r#"{"channel":"native-bad","maxConcurrentRequests":4}"#,
        r#"{"channel":"native-bad","nativeHttp":true,"maxConcurrentRequests":0}"#,
        r#"{"channel":"native-bad","nativeHttp":true,"maxConcurrentRequests":257}"#,
    ] {
        assert_eq!(
            call(runtime, "voting_advance", &advance_args(bad)).unwrap_err(),
            "INVALID_ARGUMENT",
            "{bad}"
        );
    }
    call(
        runtime,
        "voting_advance",
        &advance_args(r#"{"channel":"native-http","nativeHttp":true,"maxConcurrentRequests":4}"#),
    )
    .unwrap();
    assert_eq!(
        call(0, "voting_wait", &[s("native-http"), Value::U32(1)]).unwrap(),
        Value::None
    );
    let report = json(call(0, "voting_advance_result", &[s("native-http")]).unwrap());
    assert_eq!(
        report["quiescence"]["kind"], "needs_bundle_setup",
        "{report}"
    );
    let error = call(
        runtime,
        "voting_ballot",
        &round_args(s(r#"[{"proposalId":99,"option":0}]"#)),
    )
    .unwrap_err();
    assert!(error.contains("99"), "{error}");
    assert_eq!(
        call(
            runtime,
            "voting_open",
            &[
                s(root.join("other.db").to_str().unwrap()),
                s(""),
                Value::None
            ]
        )
        .unwrap_err(),
        "INVALID_ARGUMENT"
    );

    call(runtime, "voting_close", &[Value::U32(database)]).unwrap();
    assert_eq!(
        call(runtime, "voting_close", &[Value::U32(database)]).unwrap_err(),
        "STALE_HANDLE"
    );
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

/// #296: the driver runs off the owner thread. Here the owner thread is kept busy by
/// another call (registering a round in a second voting database, whose write waits on a
/// lock another connection holds), and the driver still runs to its end meanwhile; a
/// wallet call made while the driver runs is served at once.
#[test]
fn the_driver_runs_while_the_owner_thread_is_busy() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let root =
        std::env::temp_dir().join(format!("zcashjs-native-voting-busy-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let open = |name: &str| match call(
        runtime,
        "voting_open",
        &[
            s(root.join(name).to_str().unwrap()),
            s("wallet-1"),
            Value::None,
        ],
    )
    .unwrap()
    {
        Value::U32(handle) => handle,
        other => panic!("{other:?}"),
    };
    let (database, other) = (open("voting.db"), open("other.db"));
    register_and_ballot(runtime, database);
    let generation = wallet(runtime, &root.join("wallet"), None);
    let args = |database: u32, last: &str| {
        vec![
            Value::U32(database),
            s("testnet"),
            s(SOURCE),
            b(STATIC),
            b(DYNAMIC),
            s(ROUND_ID),
            b(ROUND),
            Value::None,
            s(last),
        ]
    };
    assert!(matches!(
        call(
            runtime,
            "voting_advance",
            &args(database, r#"{"channel":"busy-test"}"#)
        )
        .unwrap(),
        Value::None
    ));
    // A wallet call while the driver runs is not queued behind it.
    let started = std::time::Instant::now();
    call(runtime, "storage_binding", &[Value::U32(generation)]).unwrap();
    let served = started.elapsed();
    assert!(served < std::time::Duration::from_secs(1), "{served:?}");
    let report = finish("busy-test");
    assert!(matches!(report, Value::Str(_)), "{report:?}");

    // The owner thread busy (its write waits on the lock), a new driver still ends.
    let lock = rusqlite::Connection::open(root.join("other.db")).unwrap();
    lock.execute_batch("BEGIN IMMEDIATE; CREATE TABLE busy_probe (x INTEGER);")
        .unwrap();
    assert!(matches!(
        call(
            runtime,
            "voting_advance",
            &args(database, r#"{"channel":"busy-test-2"}"#)
        )
        .unwrap(),
        Value::None
    ));
    let mut ensure_args = args(other, "other round");
    ensure_args.remove(7);
    let busy = std::thread::spawn(move || call(runtime, "voting_round_ensure", &ensure_args));
    std::thread::sleep(std::time::Duration::from_millis(100));
    let report = finish("busy-test-2");
    assert!(matches!(report, Value::Str(_)), "{report:?}");
    assert!(
        !busy.is_finished(),
        "the driver ended while the owner thread was still busy"
    );
    lock.execute_batch("ROLLBACK").unwrap();
    drop(lock);
    busy.join().unwrap().unwrap();
    assert_eq!(
        call(0, "voting_advance_result", &[s("busy-test")]).unwrap_err(),
        "STALE_HANDLE",
        "an outcome is taken once"
    );
    call(runtime, "voting_close", &[Value::U32(database)]).unwrap();
    call(runtime, "voting_close", &[Value::U32(other)]).unwrap();
    call(runtime, "storage_close", &[Value::U32(generation)]).unwrap();
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

/// #297: `voting_cancel` stops a running driver; closing its database cancels it and
/// waits for it to end; a channel is never driven twice at once.
#[test]
fn drivers_are_cancelled_and_closing_detaches_from_them() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let root = std::env::temp_dir().join(format!(
        "zcashjs-native-voting-cancel-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("voting.db");
    let database = match call(
        runtime,
        "voting_open",
        &[s(path.to_str().unwrap()), s("wallet-1"), Value::None],
    )
    .unwrap()
    {
        Value::U32(handle) => handle,
        other => panic!("{other:?}"),
    };
    register_and_ballot(runtime, database);
    let args = |channel: &str| {
        vec![
            Value::U32(database),
            s("testnet"),
            s(SOURCE),
            b(STATIC),
            b(DYNAMIC),
            s(ROUND_ID),
            b(ROUND),
            Value::None,
            s(&format!(r#"{{"channel":"{channel}"}}"#)),
        ]
    };
    assert_eq!(
        call(0, "voting_cancel", &[s("cancel-none")]).unwrap(),
        Value::Bool(false)
    );
    assert_eq!(
        call(0, "voting_advance_result", &[s("cancel-none")]).unwrap_err(),
        "STALE_HANDLE"
    );
    // A cancelled driver's outcome is ABORTED at once (#366); once the driver has ended
    // its channel is gone, and cancelling it again finds nothing.
    call(runtime, "voting_advance", &args("cancel-a")).unwrap();
    let cancelled = std::time::Instant::now();
    let _ = call(0, "voting_cancel", &[s("cancel-a")]).unwrap();
    let deadline = cancelled + std::time::Duration::from_secs(120);
    loop {
        match call(0, "voting_advance_result", &[s("cancel-a")]) {
            Err(code) if code == "ABORTED" => {
                assert!(
                    std::time::Instant::now() < deadline,
                    "the driver never ended"
                );
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(code) if code == "STALE_HANDLE" => break,
            other => panic!("{other:?}"),
        }
    }
    eprintln!(
        "the cancelled driver ended {:?} after voting_cancel",
        cancelled.elapsed()
    );
    assert_eq!(
        call(0, "voting_cancel", &[s("cancel-a")]).unwrap(),
        Value::Bool(false)
    );
    // voting_close cancels a driver still running on its database and detaches from it
    // (#366): the driver's outcome is no longer pending; a channel still held is never
    // driven again.
    call(runtime, "voting_advance", &args("cancel-b")).unwrap();
    assert_eq!(
        call(runtime, "voting_advance", &args("cancel-b")).unwrap_err(),
        "INVALID_ARGUMENT",
        "a channel already driven"
    );
    call(runtime, "voting_close", &[Value::U32(database)]).unwrap();
    assert!(
        !matches!(
            call(0, "voting_advance_result", &[s("cancel-b")]).unwrap_or(Value::Bool(true)),
            Value::None
        ),
        "the driver was stopped when voting_close returned"
    );
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn host_replies_are_validated() {
    let reply = |id: &str, meta: &str, body: Value| {
        call(0, "voting_host_reply", &[s("c"), s(id), s(meta), body])
    };
    assert_eq!(
        reply("x", "{}", Value::None).unwrap_err(),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        reply("1", r#"{"status":200,"failure":"after"}"#, Value::None).unwrap_err(),
        "INVALID_ARGUMENT"
    );
    // A failure has no body; the body is bytes, never in the JSON (#346).
    assert_eq!(
        reply("1", r#"{"failure":"after","message":"x"}"#, b(b"x")).unwrap_err(),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        reply("1", r#"{"status":200,"body":"6869"}"#, Value::None).unwrap_err(),
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        call(
            0,
            "voting_host_reply",
            &[s("c"), s("1"), s(r#"{"status":200}"#)]
        )
        .unwrap_err(),
        "INVALID_ARGUMENT"
    );
    // Nothing waits for request 999999.
    assert!(matches!(
        reply("999999", r#"{"status":200}"#, b(b"")).unwrap(),
        Value::Bool(false)
    ));
}

/// #346: the host's requests and replies carry their bodies as bytes (8 MiB each way here),
/// never as hex in JSON.
#[test]
fn host_bodies_cross_as_bytes() {
    use zcashjs_bindings_voting::route::{HostFetch, HostRequest, Queue};
    let channel = "bytes-test";
    // No driver on the channel: a wait ends at once.
    assert_eq!(
        call(0, "voting_wait", &[s(channel), Value::U32(1)]).unwrap(),
        Value::None
    );
    assert_eq!(
        call(0, "voting_wait", &[s(channel), Value::U32(2)]).unwrap_err(),
        "INVALID_ARGUMENT"
    );
    let upload: Vec<u8> = (0..8 * 1024 * 1024u32)
        .map(|i| (i * 7 + (i >> 11)) as u8)
        .collect();
    let download: Vec<u8> = (0..8 * 1024 * 1024u32)
        .map(|i| (i * 13 + (i >> 9)) as u8)
        .collect();
    let request = HostRequest {
        method: "POST".into(),
        url: "https://pir.invalid/query".into(),
        headers: vec![("content-type".into(), "application/octet-stream".into())],
        body: upload.clone(),
        timeout_ms: 60_000,
        max_response_bytes: 8 * 1024 * 1024,
    };
    let engine = std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(Queue::new(channel).fetch(request))
    });
    // The host takes the request: its metadata as JSON, then the body's bytes.
    let next = loop {
        match call(0, "voting_host_next", &[s(channel)]).unwrap() {
            Value::Bytes(bytes) => break bytes,
            Value::None => std::thread::sleep(std::time::Duration::from_millis(2)),
            other => panic!("{other:?}"),
        }
    };
    let length = u32::from_le_bytes(next[..4].try_into().unwrap()) as usize;
    let meta: serde_json::Value = serde_json::from_slice(&next[4..4 + length]).unwrap();
    assert_eq!(meta["method"], "POST");
    assert_eq!(meta["maxResponseBytes"], 8 * 1024 * 1024);
    assert!(meta.get("body").is_none());
    assert!(
        next[4 + length..] == upload[..],
        "the request body is intact"
    );
    let id = meta["id"].to_string();
    assert_eq!(
        call(
            0,
            "voting_host_reply",
            &[
                s(channel),
                s(&id),
                s(r#"{"status":200,"headers":[["x-kind","pir"]]}"#),
                b(&download)
            ]
        )
        .unwrap(),
        Value::Bool(true)
    );
    let response = engine.join().unwrap().unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(
        response.headers,
        [("x-kind".to_string(), "pir".to_string())]
    );
    assert!(response.body == download, "the response body is intact");
    zcashjs_bindings_voting::route::close(channel);
}

const PARAMS: &str = r#"{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}"#;

fn wallet(runtime: u64, directory: &std::path::Path, key: Option<[u8; 32]>) -> u32 {
    let key = key.map_or(Value::None, |k| Value::Bytes(k.to_vec()));
    match call(
        runtime,
        "storage_initialize_native",
        &[
            s(directory.to_str().unwrap()),
            s("zcash-js-network/1"),
            b(PARAMS.as_bytes()),
            b(&[3; 32]),
            key,
        ],
    )
    .unwrap()
    {
        Value::U32(generation) => generation,
        other => panic!("{other:?}"),
    }
}
fn voting(runtime: u64, path: &str, generation: u32) -> Result<u32, String> {
    call(
        runtime,
        "voting_open",
        &[s(path), s("wallet-1"), Value::U32(generation)],
    )
    .map(|value| match value {
        Value::U32(handle) => handle,
        other => panic!("{other:?}"),
    })
}
fn register_and_ballot(runtime: u64, database: u32) {
    let round_args = |last: Value| {
        vec![
            Value::U32(database),
            s("testnet"),
            s(SOURCE),
            b(STATIC),
            b(DYNAMIC),
            s(ROUND_ID),
            b(ROUND),
            last,
        ]
    };
    call(
        runtime,
        "voting_round_ensure",
        &round_args(s("staging round")),
    )
    .unwrap();
    call(
        runtime,
        "voting_ballot",
        &round_args(s(r#"[{"proposalId":1,"option":0}]"#)),
    )
    .unwrap();
}
fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// An encrypted wallet's voting database sits in the wallet's directory, encrypted
/// with the wallet's key (its own file kinds), never in a plaintext WAL.
#[test]
fn an_encrypted_wallet_encrypts_its_voting_database() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let root =
        std::env::temp_dir().join(format!("zcashjs-native-voting-enc-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let (sealed, plain) = (root.join("sealed"), root.join("plain"));
    let encrypted = wallet(runtime, &sealed, Some([7; 32]));
    let plaintext = wallet(runtime, &plain, None);

    let database = voting(runtime, "", encrypted).unwrap();
    register_and_ballot(runtime, database);
    call(runtime, "voting_close", &[Value::U32(database)]).unwrap();
    let bytes = std::fs::read(sealed.join("voting.db")).unwrap();
    assert!(
        bytes.starts_with(b"ZJSWENC1") && bytes[8] == 3,
        "voting.db is sealed as its own kind"
    );
    for secret in [
        &b"SQLite format 3"[..],
        b"wallet-1",
        ROUND_ID.as_bytes(),
        b"staging round",
    ] {
        assert!(
            !contains(&bytes, secret),
            "plaintext {:?} in voting.db",
            String::from_utf8_lossy(secret)
        );
    }
    for name in ["voting.db-wal", "voting.db-shm"] {
        assert!(!sealed.join(name).exists(), "{name}");
    }
    // Reopened with the same key, it reads back.
    let database = voting(runtime, "", encrypted).unwrap();
    register_and_ballot(runtime, database);
    call(runtime, "voting_close", &[Value::U32(database)]).unwrap();
    // An encrypted wallet's voting data is never put elsewhere in plaintext.
    assert_eq!(
        voting(runtime, root.join("voting.db").to_str().unwrap(), encrypted).unwrap_err(),
        "INVALID_ARGUMENT"
    );

    // A plaintext wallet keeps a plaintext voting database beside it.
    let database = voting(runtime, "", plaintext).unwrap();
    register_and_ballot(runtime, database);
    call(runtime, "voting_close", &[Value::U32(database)]).unwrap();
    assert!(
        std::fs::read(plain.join("voting.db"))
            .unwrap()
            .starts_with(b"SQLite format 3\0")
    );
    // Mismatches fail before SQLite reads: plaintext beside an encrypted wallet, and
    // the reverse.
    std::fs::copy(plain.join("voting.db"), sealed.join("voting.db")).unwrap();
    assert_eq!(
        voting(runtime, "", encrypted).unwrap_err(),
        "STORAGE_KEY_MISMATCH"
    );
    std::fs::write(plain.join("voting.db"), &bytes).unwrap();
    assert_eq!(
        voting(runtime, "", plaintext).unwrap_err(),
        "STORAGE_KEY_MISMATCH"
    );

    for generation in [encrypted, plaintext] {
        call(runtime, "storage_close", &[Value::U32(generation)]).unwrap();
    }
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

/// #102: an encrypted wallet's voting database closes with the wallet. Voting calls
/// after the wallet closes get STALE_HANDLE and never write a plaintext journal, and the
/// voting data reopens with the wallet.
#[test]
fn voting_closes_with_its_encrypted_wallet() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let root = std::env::temp_dir().join(format!(
        "zcashjs-native-voting-close-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let dir = root.join("wallet");
    let generation = wallet(runtime, &dir, Some([5; 32]));
    let database = voting(runtime, "", generation).unwrap();
    register_and_ballot(runtime, database);
    call(runtime, "storage_close", &[Value::U32(generation)]).unwrap();
    let round_args = vec![
        Value::U32(database),
        s("testnet"),
        s(SOURCE),
        b(STATIC),
        b(DYNAMIC),
        s(ROUND_ID),
        b(ROUND),
        s(r#"[{"proposalId":1,"option":1}]"#),
    ];
    assert_eq!(
        call(runtime, "voting_ballot", &round_args).unwrap_err(),
        "STALE_HANDLE"
    );
    assert!(
        !dir.join("voting.db-journal").exists(),
        "no journal written after the wallet closed"
    );
    assert!(
        std::fs::read(dir.join("voting.db"))
            .unwrap()
            .starts_with(b"ZJSWENC1")
    );
    // Without its wallet open, no keys are registered: the sealed file is refused.
    assert_eq!(
        voting(runtime, dir.join("voting.db").to_str().unwrap(), 999).unwrap_err(),
        "STORAGE_KEY_MISMATCH"
    );
    let generation = wallet(runtime, &dir, Some([5; 32]));
    let database = voting(runtime, "", generation).unwrap();
    register_and_ballot(runtime, database);
    call(runtime, "voting_close", &[Value::U32(database)]).unwrap();
    call(runtime, "storage_close", &[Value::U32(generation)]).unwrap();
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

/// #95: the round-building calls are stateless engine calls.
#[test]
fn round_building_calls_are_reachable() {
    assert_eq!(
        call(
            0,
            "voting_round_anchor",
            &[Value::Bytes(b"not a tree state".to_vec())]
        )
        .unwrap_err(),
        "INVALID_ARGUMENT"
    );
    let layout = s(r#"{"pirDepth":19,"tier0Layers":12,"tier1Layers":7,"polyLen":4096}"#);
    assert_eq!(
        call(
            0,
            "voting_round_attest",
            &[
                s("zz"),
                Value::Bytes(vec![7; 32]),
                layout,
                s("k"),
                Value::Bytes(vec![1; 32])
            ]
        )
        .unwrap_err(),
        "INVALID_ARGUMENT"
    );
}

/// The recoverable hotkey through the native call path (#347): bytes, the same for the same
/// mnemonic, account and round, on the owner thread where the signer lives.
#[test]
fn the_recoverable_hotkey_is_derived_on_the_owner_thread() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let root = std::env::temp_dir().join(format!(
        "zcashjs-native-voting-derive-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let generation = wallet(runtime, &root.join("wallet"), None);
    let mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
    let created = json(
        call(
            runtime,
            "signer_create_account",
            &[
                Value::U32(generation),
                s("account_import_hd"),
                s(r#"{"accountIndex":0,"birthday":"fullScan"}"#),
                b(mnemonic.as_bytes()),
                b(b""),
            ],
        )
        .unwrap(),
    );
    let token = created["signerToken"].as_u64().unwrap() as u32;
    let account = created["account"]["id"].as_str().unwrap().to_string();
    let derive = |round: &str| {
        call(
            runtime,
            "voting_hotkey_derive",
            &[
                Value::U32(token),
                Value::U32(generation),
                s(&account),
                s("regtest"),
                s(round),
            ],
        )
    };
    // Not yet bound to the account.
    assert_eq!(derive(ROUND_ID).unwrap_err(), "SIGNER_REQUIRED");
    call(
        runtime,
        "signer_bind",
        &[Value::U32(token), Value::U32(generation), s(&account)],
    )
    .unwrap();
    let Value::Bytes(first) = derive(ROUND_ID).unwrap() else {
        panic!("not bytes")
    };
    assert_eq!(first.len(), 64 + 43);
    let Value::Bytes(again) = derive(ROUND_ID).unwrap() else {
        panic!("not bytes")
    };
    assert_eq!(first, again);
    let Value::Bytes(other) = derive(&"1".repeat(64)).unwrap() else {
        panic!("not bytes")
    };
    assert_ne!(first[..64], other[..64]);
    assert_eq!(derive("not a round").unwrap_err(), "INVALID_ARGUMENT");
    let _ = std::fs::remove_dir_all(&root);
}

/// Answers each connection on `listener` with the next of `replies`, and records each
/// request's head.
fn serve(
    listener: std::net::TcpListener,
    replies: Vec<&'static str>,
) -> std::thread::JoinHandle<Vec<String>> {
    use std::io::{Read, Write};
    std::thread::spawn(move || {
        let mut heads = Vec::new();
        for reply in replies {
            let (mut stream, _) = listener.accept().unwrap();
            let mut head = Vec::new();
            let mut byte = [0u8];
            while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap() == 1 {
                head.push(byte[0]);
            }
            heads.push(String::from_utf8(head).unwrap());
            stream.write_all(reply.as_bytes()).unwrap();
        }
        heads
    })
}

#[test]
fn the_host_gets_configs_and_rounds_natively_refusing_redirects() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = serve(
        listener,
        vec![
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nSet-Cookie: id=1\r\nConnection: close\r\n\r\nhello",
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: /elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ],
    );
    let get = |id: &str, path: &str| {
        call(
            0,
            "voting_fetch",
            &[s(id), s(&format!("{base}{path}")), Value::U32(10_000)],
        )
    };
    assert_eq!(get("host-get", "/config").unwrap(), b(b"hello"));
    assert_eq!(
        get("host-get", "/round").unwrap_err(),
        format!("TRANSPORT_ERROR: {base}/round: redirected.")
    );
    let heads = server.join().unwrap();
    assert_eq!(heads.len(), 2, "the redirect was followed");
    assert!(
        heads
            .iter()
            .all(|head| !head.to_ascii_lowercase().contains("cookie"))
    );
    // Nothing in flight under an id: nothing to cancel.
    assert_eq!(
        call(0, "voting_fetch_cancel", &[s("host-get")]).unwrap(),
        Value::Bool(false)
    );
    assert_eq!(
        get("", "/config").unwrap_err(),
        "INVALID_ARGUMENT",
        "an empty id"
    );
}
