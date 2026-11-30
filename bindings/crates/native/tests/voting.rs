//! Voting through the native call path (the one React Native uses), on a
//! runtime's owner thread, against Valar's staging config and round.
use zcashjs_bindings_native::wire::{self, Value};

const STATIC: &[u8] = include_bytes!("../../voting/tests/fixtures/stage-static-voting-config.json");
const DYNAMIC: &[u8] = include_bytes!("../../voting/tests/fixtures/stage-dynamic-voting-config.json");
const ROUND: &[u8] = include_bytes!("../../voting/tests/fixtures/stage-round.json");
const SOURCE: &str = "https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f";
const ROUND_ID: &str = "feb05137d34830ee7af826965b187bab1ee427f1db7af99df9bfade66331a72d";

fn call(runtime: u64, name: &str, values: &[Value]) -> Result<Value, String> {
    let mut args = Vec::new();
    for value in values { wire::encode_value(&mut args, value); }
    let bytes = zcashjs_bindings_native::call(runtime, name, &args);
    let mut decoded = wire::decode_args(&bytes[1..]).expect("result encoding");
    match (bytes[0], decoded.remove(0)) {
        (0, value) => Ok(value),
        (_, Value::Str(code)) => Err(code),
        (_, other) => Err(format!("{other:?}")),
    }
}
fn s(text: &str) -> Value { Value::Str(text.into()) }
fn b(bytes: &[u8]) -> Value { Value::Bytes(bytes.to_vec()) }
fn json(value: Value) -> serde_json::Value {
    match value { Value::Str(text) => serde_json::from_str(&text).unwrap(), other => panic!("{other:?}") }
}

#[test]
fn a_round_is_resolved_registered_balloted_and_driven_through_the_native_runtime() {
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let config = json(call(runtime, "voting_config_resolve", &[s(SOURCE), b(STATIC), b(DYNAMIC), Value::None]).unwrap());
    assert!(config["authenticated_rounds"].as_array().unwrap().iter().any(|r| r["round_id"] == ROUND_ID));
    let round = json(call(runtime, "voting_round_trusted", &[s(SOURCE), b(STATIC), b(DYNAMIC), s(ROUND_ID), b(ROUND)]).unwrap());
    let proposals: Vec<u64> = round["proposals"].as_array().unwrap().iter().map(|p| p["id"].as_u64().unwrap()).collect();
    assert!(!proposals.is_empty());
    let hotkey = json(call(runtime, "voting_hotkey_generate", &[s("testnet")]).unwrap());
    assert_eq!(hex::decode(hotkey["secret"].as_str().unwrap()).unwrap().len(), 64);

    let root = std::env::temp_dir().join(format!("zcashjs-native-voting-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let database = match call(runtime, "voting_open", &[s(root.join("voting.db").to_str().unwrap()), s("wallet-1")]).unwrap() {
        Value::U32(handle) => handle, other => panic!("{other:?}"),
    };
    let round_args = |last: Value| vec![Value::U32(database), s("testnet"), s(SOURCE), b(STATIC), b(DYNAMIC), s(ROUND_ID), b(ROUND), last];
    call(runtime, "voting_round_ensure", &round_args(s("staging round"))).unwrap();
    let choices: Vec<serde_json::Value> = proposals.iter().map(|id| serde_json::json!({"proposalId": id, "option": 0})).collect();
    call(runtime, "voting_ballot", &round_args(s(&serde_json::to_string(&choices).unwrap()))).unwrap();
    // The driver runs on the owner thread; meanwhile "JavaScript" polls for
    // host requests on runtime 0, which must answer without waiting for it.
    let polling = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let poller = {
        let polling = std::sync::Arc::clone(&polling);
        std::thread::spawn(move || {
            let mut polls = 0u32;
            while polling.load(std::sync::atomic::Ordering::SeqCst) {
                assert!(matches!(call(0, "voting_host_next", &[]).unwrap(), Value::None), "a fresh round requests nothing");
                polls += 1;
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            polls
        })
    };
    let report = json(call(runtime, "voting_advance", &round_args(s(""))).unwrap());
    polling.store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(poller.join().unwrap() > 0);
    assert_eq!(report["quiescence"]["kind"], "needs_bundle_setup", "{report}");
    let error = call(runtime, "voting_ballot", &round_args(s(r#"[{"proposalId":99,"option":0}]"#))).unwrap_err();
    assert!(error.contains("99"), "{error}");
    assert_eq!(call(runtime, "voting_open", &[s(root.join("other.db").to_str().unwrap()), s("")]).unwrap_err(), "INVALID_ARGUMENT");

    call(runtime, "voting_close", &[Value::U32(database)]).unwrap();
    assert_eq!(call(runtime, "voting_close", &[Value::U32(database)]).unwrap_err(), "STALE_HANDLE");
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn host_replies_are_validated() {
    assert_eq!(call(0, "voting_host_reply", &[s("x"), s("{}")]).unwrap_err(), "INVALID_ARGUMENT");
    assert_eq!(call(0, "voting_host_reply", &[s("1"), s(r#"{"status":200,"failure":"after"}"#)]).unwrap_err(), "INVALID_ARGUMENT");
    // Nothing waits for request 999999.
    assert!(matches!(call(0, "voting_host_reply", &[s("999999"), s(r#"{"status":200,"body":""}"#)]).unwrap(), Value::Bool(false)));
}
