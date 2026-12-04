//! Native front-end for zcashjs-bindings-core.
//!
//! A small C ABI (see `include/zakura_native.h`) carries the same functions,
//! argument orders and string error codes as the wasm-bindgen exports, so the
//! zcash.js glue runs unchanged on React Native (JSI) and in host tests (FFI).
mod dispatch;
pub mod ffi;
#[cfg(all(feature = "grpc", not(target_family = "wasm")))]
pub mod grpc;
#[cfg(all(feature = "voting", not(target_family = "wasm")))]
mod http;
#[cfg(all(any(feature = "grpc", feature = "voting"), not(target_family = "wasm")))]
mod net;
mod proving;
mod runtime;
mod session;
#[cfg(feature = "wallet")]
mod storage;
#[cfg(feature = "wallet")]
mod vfs;
#[cfg(feature = "voting")]
mod voting;
#[cfg(all(test, feature = "wallet"))]
mod wipe_tests;
pub mod wire;

/// Version of the C ABI and argument encoding. Bump on incompatible change.
pub const ABI_VERSION: u32 = 1;

/// Build identity reported to the zcash.js loader, which compares it with the
/// native profile it was built against (native code ships inside the app binary,
/// so it is identified rather than hash-checked like WASM bytes).
pub fn identity() -> String {
    serde_json::json!({
        "format": "zakura-native/1",
        "abiVersion": ABI_VERSION,
        "crate": env!("CARGO_PKG_VERSION"),
        "revision": option_env!("ZAKURA_NATIVE_REVISION").unwrap_or("unversioned"),
        "dependencyGraphSha256": option_env!("ZAKURA_NATIVE_GRAPH_SHA256").unwrap_or("unversioned"),
        "target": format!("{}-{}", std::env::consts::ARCH, std::env::consts::OS),
        "wallet": cfg!(feature = "wallet"),
        "voting": cfg!(feature = "voting"),
        // Native gRPC to lightwalletd (src/grpc.rs), which zcash.js uses on React Native.
        "grpc": cfg!(all(feature = "grpc", not(target_family = "wasm"))),
        // The voting engine performs the round driver's HTTP itself (src/http.rs), and a
        // host waits on a run with `voting_wait` instead of polling it (#346).
        "votingHttp": cfg!(all(feature = "voting", not(target_family = "wasm"))),
    })
    .to_string()
}

/// Rust-level entry used by tests and embedders: run one call to completion.
pub fn call(runtime: u64, name: &str, args: &[u8]) -> Vec<u8> {
    match wire::decode_args(args) {
        Ok(values) => runtime::wait(runtime::start(runtime, name.to_owned(), wire::Args(values))),
        Err(code) => wire::error(code),
    }
}
/// Start a call and return its ticket (see `poll`).
pub fn start(runtime: u64, name: &str, args: &[u8]) -> u64 {
    match wire::decode_args(args) {
        Ok(values) => runtime::start(runtime, name.to_owned(), wire::Args(values)),
        Err(code) => runtime::start(
            0,
            "__invalid".into(),
            wire::Args(vec![wire::Value::Str(code.into())]),
        ),
    }
}
pub use runtime::{create as runtime_create, destroy as runtime_destroy, poll};

/// WASI reactor initialization (wasm32-wasip1-threads), as wasi-libc's crt1-reactor
/// `_initialize` does it: set up the main thread's pthread record, then run the
/// module's constructors (wasi-libc's preopens and environment among them), once.
/// The host calls it before anything else; rustc links no reactor startup into a
/// cdylib on this target, and without the thread record pthread_create never returns.
#[cfg(target_os = "wasi")]
#[unsafe(no_mangle)]
pub extern "C" fn _initialize() {
    use std::sync::atomic::{AtomicBool, Ordering};
    static DONE: AtomicBool = AtomicBool::new(false);
    unsafe extern "C" {
        fn __wasi_init_tp();
        fn __wasm_call_ctors();
    }
    if !DONE.swap(true, Ordering::AcqRel) {
        unsafe {
            __wasi_init_tp();
            __wasm_call_ctors();
        }
    }
}
