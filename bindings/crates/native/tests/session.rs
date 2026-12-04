//! Sessions (#350): closing one releases what its JavaScript runtime left behind on
//! runtime 0 (gRPC calls, native objects) and its runtimes, as a bundle reload does.
use std::time::{Duration, Instant};
use zcashjs_bindings_native::ffi::{
    zb_buffer_free, zb_session_call, zb_session_close, zb_session_open, zb_session_runtime_create,
};
use zcashjs_bindings_native::wire::{self, Value};

fn encode(values: &[Value]) -> Vec<u8> {
    let mut out = Vec::new();
    values.iter().for_each(|v| wire::encode_value(&mut out, v));
    out
}

/// One call of `session`, as the JSI transport's `call` makes it.
fn call(session: u64, runtime: u64, name: &str, args: &[Value]) -> Vec<u8> {
    let args = encode(args);
    let buffer = unsafe {
        zb_session_call(
            session,
            runtime,
            name.as_ptr(),
            name.len(),
            args.as_ptr(),
            args.len(),
        )
    };
    let bytes = unsafe { std::slice::from_raw_parts(buffer.ptr, buffer.len) }.to_vec();
    unsafe { zb_buffer_free(buffer) };
    bytes
}

fn value(bytes: &[u8]) -> Value {
    assert_eq!(bytes[0], wire::OK, "{bytes:?}");
    let mut values = wire::decode_args(&bytes[1..]).unwrap();
    assert_eq!(values.len(), 1);
    values.pop().unwrap()
}

fn fixture() -> serde_json::Value {
    serde_json::from_str(include_str!("../../../tests/parity-fixture.json")).unwrap()
}

fn viewing(session: u64) -> u64 {
    let fixture = fixture();
    let args = [
        Value::Bytes(fixture["parameters"].as_str().unwrap().as_bytes().to_vec()),
        Value::Str("ufvk".into()),
        Value::Str(fixture["ufvk"].as_str().unwrap().into()),
        Value::Str(r#"["transparent","sapling","ironwood"]"#.into()),
    ];
    match value(&call(session, 0, "viewing_open", &args)) {
        Value::Handle(handle) => handle,
        other => panic!("viewing_open returned {other:?}"),
    }
}

#[test]
fn closing_a_session_frees_its_objects_and_refuses_its_later_calls() {
    let session = opened();
    let other = opened();
    let (mine, theirs, nobodys) = (viewing(session), viewing(other), viewing(0));
    let describe = |session, handle| {
        call(
            session,
            0,
            "ViewingHandle.describe",
            &[Value::Handle(handle)],
        )
    };
    assert_eq!(describe(session, mine)[0], wire::OK);
    zb_session_close(session);
    // Its object is gone (a freed handle reads as CLOSED); the others' stay.
    assert_eq!(describe(other, mine), wire::error("CLOSED"));
    assert_eq!(describe(other, theirs)[0], wire::OK);
    assert_eq!(describe(other, nobodys)[0], wire::OK);
    // The closed session starts nothing more.
    assert_eq!(call(session, 0, "identity", &[]), wire::fatal("CLOSED"));
    assert_eq!(zb_session_runtime_create(session), 0);
    zb_session_close(session); // Idempotent.
    zb_session_close(other);
    assert_eq!(describe(0, theirs), wire::error("CLOSED"));
    assert_eq!(describe(0, nobodys)[0], wire::OK);
    call(0, 0, "free", &[Value::Handle(nobodys)]);
}

#[test]
fn closing_a_session_destroys_its_runtimes() {
    let session = opened();
    let runtime = zb_session_runtime_create(session);
    assert_ne!(runtime, 0);
    assert_eq!(call(session, runtime, "identity", &[])[0], wire::OK);
    zb_session_close(session);
    assert_eq!(call(0, runtime, "identity", &[]), wire::fatal("CLOSED"));
}

#[test]
fn closing_a_session_cancels_its_grpc_calls() {
    // A server that accepts connections and never answers: the call stays open.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        let mut held = Vec::new();
        for socket in listener.incoming() {
            held.push(socket);
        }
    });
    let session = opened();
    let open = |session| {
        let args = [
            Value::Str(url.clone()),
            Value::Str("GetMempoolStream".into()),
            Value::Bytes(Vec::new()),
            Value::None,
            Value::U32(60_000),
            Value::U32(2),
            Value::U32(4 * 1024 * 1024),
            Value::U32(64 * 1024 * 1024),
        ];
        match value(&call(session, 0, "grpc_open", &args)) {
            Value::U32(id) => id,
            other => panic!("grpc_open returned {other:?}"),
        }
    };
    let (mine, other) = (open(session), open(0));
    // A read pending when the session closes ends with ABORTED.
    let pending = zcashjs_bindings_native::start(0, "grpc_next", &encode(&[Value::U32(mine)]));
    std::thread::sleep(Duration::from_millis(50));
    zb_session_close(session);
    let deadline = Instant::now() + Duration::from_secs(5);
    let result = loop {
        let result = zcashjs_bindings_native::poll(pending);
        if result != [wire::PENDING] {
            break result;
        }
        assert!(Instant::now() < deadline, "the pending read never ended");
        std::thread::sleep(Duration::from_millis(5));
    };
    assert_eq!(result, wire::error("ABORTED"));
    // The call is released; the other session's call is not.
    let next = |id: u32| zcashjs_bindings_native::call(0, "grpc_next", &encode(&[Value::U32(id)]));
    assert_eq!(next(mine), wire::error("CLOSED"));
    let still = zcashjs_bindings_native::start(0, "grpc_next", &encode(&[Value::U32(other)]));
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(zcashjs_bindings_native::poll(still), [wire::PENDING]);
    zcashjs_bindings_native::call(0, "grpc_cancel", &encode(&[Value::U32(other)]));
    // A closed session opens no call.
    let args = [
        Value::Str(url.clone()),
        Value::Str("GetLatestBlock".into()),
        Value::Bytes(Vec::new()),
        Value::None,
        Value::U32(1000),
        Value::U32(0),
        Value::U32(1024),
        Value::U32(1024),
    ];
    assert_eq!(call(session, 0, "grpc_open", &args), wire::fatal("CLOSED"));
}

fn opened() -> u64 {
    let session = zb_session_open();
    assert_ne!(session, 0);
    session
}
