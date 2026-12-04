//! Calls that wait on disk never block the caller (#281): runtime 0 file and
//! proving-parameter calls run on a worker thread, and owner calls queue behind a busy
//! owner thread without blocking `start`. A FIFO stands in for a slow file: reading it
//! blocks until the test writes, so "still pending" is deterministic.
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::channel;
use std::time::Duration;
use zcashjs_bindings_native::wire::{self, Value};

const PARAMS: &str = r#"{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}"#;
// SHA-256("abc").
const ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

fn args(values: &[Value]) -> Vec<u8> {
    let mut out = Vec::new();
    for value in values {
        wire::encode_value(&mut out, value);
    }
    out
}
fn value(bytes: Vec<u8>) -> Value {
    assert_eq!(bytes[0], 0, "call failed: {bytes:?}");
    wire::decode_args(&bytes[1..]).expect("result").remove(0)
}
fn fifo(name: &str) -> (PathBuf, PathBuf) {
    let root =
        std::env::temp_dir().join(format!("zakura-off-thread-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("slow.params");
    let made = std::process::Command::new("mkfifo")
        .arg(&path)
        .status()
        .unwrap();
    assert!(made.success(), "mkfifo");
    (root, path)
}
fn wait(ticket: u64) -> Vec<u8> {
    loop {
        let bytes = zcashjs_bindings_native::poll(ticket);
        if bytes != [wire::PENDING] {
            return bytes;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}
/// Open the FIFO's writing end (this waits for its reader) and send "abc".
fn release(path: &Path) {
    let mut writer = std::fs::OpenOptions::new().write(true).open(path).unwrap();
    writer.write_all(b"abc").unwrap();
}
/// `start` on another thread, so a call that wrongly runs in place fails the test
/// instead of hanging it.
fn start_returns(runtime: u64, name: &'static str, request: Vec<u8>, path: &Path) -> u64 {
    let (tx, rx) = channel();
    std::thread::spawn(move || tx.send(zcashjs_bindings_native::start(runtime, name, &request)));
    match rx.recv_timeout(Duration::from_secs(20)) {
        Ok(ticket) => ticket,
        Err(_) => {
            release(path);
            panic!("{name} ran on the calling thread");
        }
    }
}

#[test]
fn stateless_file_calls_run_off_the_calling_thread() {
    let (root, path) = fifo("stateless");
    let name = Value::Str(path.to_str().unwrap().into());
    let hash = start_returns(0, "file_sha256", args(std::slice::from_ref(&name)), &path);
    // Queued behind the hash on the same worker, in order.
    let size = start_returns(0, "file_size", args(std::slice::from_ref(&name)), &path);
    assert_eq!(zcashjs_bindings_native::poll(hash), vec![wire::PENDING]);
    assert_eq!(zcashjs_bindings_native::poll(size), vec![wire::PENDING]);
    // Other stateless calls are not queued behind it.
    assert!(matches!(
        value(zcashjs_bindings_native::call(
            0,
            "sha256",
            &args(&[Value::Bytes(b"abc".to_vec())])
        )),
        Value::Bytes(_)
    ));
    release(&path);
    assert_eq!(value(wait(hash)), Value::Str(ABC.into()));
    assert!(matches!(value(wait(size)), Value::U32(0)));

    // Proving parameters: read, length- and hash-checked, then cached, off the caller.
    let load = start_returns(
        0,
        "proving_load",
        args(&[name, Value::Str(ABC.into()), Value::U32(3)]),
        &path,
    );
    assert_eq!(zcashjs_bindings_native::poll(load), vec![wire::PENDING]);
    release(&path);
    let Value::Bytes(token) = value(wait(load)) else {
        panic!("token")
    };
    assert_eq!(&token[..8], b"ZBPARAM1");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn owner_calls_start_while_the_owner_is_busy() {
    let (root, path) = fifo("owner");
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    // Occupy the owner thread on a read that waits for the test.
    let busy = zcashjs_bindings_native::start(
        runtime,
        "file_sha256",
        &args(&[Value::Str(path.to_str().unwrap().into())]),
    );
    let open = start_returns(
        runtime,
        "storage_initialize_native",
        args(&[
            Value::Str(root.join("wallet").to_str().unwrap().into()),
            Value::Str("zcash-js-network/1".into()),
            Value::Bytes(PARAMS.as_bytes().to_vec()),
            Value::Bytes(vec![3; 32]),
            Value::None,
        ]),
        &path,
    );
    let describe = start_returns(runtime, "signer_describe", args(&[Value::U32(1)]), &path);
    assert_eq!(zcashjs_bindings_native::poll(busy), vec![wire::PENDING]);
    assert_eq!(zcashjs_bindings_native::poll(open), vec![wire::PENDING]);
    assert_eq!(zcashjs_bindings_native::poll(describe), vec![wire::PENDING]);
    release(&path);
    assert_eq!(value(wait(busy)), Value::Str(ABC.into()));
    let Value::U32(generation) = value(wait(open)) else {
        panic!("generation")
    };
    assert_eq!(wait(describe)[0], 1, "no signer 1");
    let close =
        zcashjs_bindings_native::start(runtime, "storage_close", &args(&[Value::U32(generation)]));
    assert_eq!(value(wait(close)), Value::None);
    zcashjs_bindings_native::runtime_destroy(runtime);
    std::fs::remove_dir_all(root).unwrap();
}

/// Destroying a runtime lets the call it is running finish, and fails the calls still
/// queued behind it with CLOSED without running them, so its wallets close right after
/// the current call (#376).
#[test]
fn destroy_fails_queued_calls_without_running_them() {
    use std::os::unix::fs::OpenOptionsExt;
    let (root, path) = fifo("destroy");
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    let busy = zcashjs_bindings_native::start(
        runtime,
        "file_sha256",
        &args(&[Value::Str(path.to_str().unwrap().into())]),
    );
    // The owner is running `busy` once the FIFO has a reader: until then a
    // non-blocking open of its writing end fails.
    let mut writer = loop {
        match std::fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&path)
        {
            Ok(writer) => break writer,
            Err(_) => std::thread::sleep(Duration::from_millis(1)),
        }
    };
    // Queued behind it: had they run, the wallet would be in `root/wallet`.
    let wallet = root.join("wallet");
    let open = zcashjs_bindings_native::start(
        runtime,
        "storage_initialize_native",
        &args(&[
            Value::Str(wallet.to_str().unwrap().into()),
            Value::Str("zcash-js-network/1".into()),
            Value::Bytes(PARAMS.as_bytes().to_vec()),
            Value::Bytes(vec![3; 32]),
            Value::None,
        ]),
    );
    let identity = zcashjs_bindings_native::start(runtime, "identity", &[]);
    zcashjs_bindings_native::runtime_destroy(runtime);
    writer.write_all(b"abc").unwrap();
    drop(writer);
    assert_eq!(value(wait(busy)), Value::Str(ABC.into()));
    assert_eq!(wait(open), wire::fatal("CLOSED"));
    assert_eq!(wait(identity), wire::fatal("CLOSED"));
    assert!(!wallet.exists(), "a queued call ran after destroy");
    // Calls started after destroy are refused the same way.
    let late = zcashjs_bindings_native::start(runtime, "identity", &[]);
    assert_eq!(wait(late), wire::fatal("CLOSED"));
    std::fs::remove_dir_all(root).unwrap();
}
