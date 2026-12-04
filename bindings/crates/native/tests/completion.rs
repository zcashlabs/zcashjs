//! `zb_call_start_cb`: calls that complete through a callback instead of a waiting
//! thread (#284). Each completion runs exactly once, on whichever thread finishes the
//! call, including calls queued on a runtime that is then destroyed.
use std::ffi::c_void;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;
use zcashjs_bindings_native::ffi::{self, ZbBuffer};
use zcashjs_bindings_native::wire::{self, Value};

/// The context of one call: where its result goes.
struct Call {
    id: usize,
    results: Sender<(usize, Vec<u8>)>,
}

unsafe extern "C" fn done(context: *mut c_void, result: ZbBuffer) {
    let call = unsafe { Box::from_raw(context as *mut Call) };
    let bytes = unsafe { std::slice::from_raw_parts(result.ptr, result.len) }.to_vec();
    unsafe { ffi::zb_buffer_free(result) };
    call.results.send((call.id, bytes)).unwrap();
}

fn start(runtime: u64, name: &str, args: &[u8], id: usize, results: &Sender<(usize, Vec<u8>)>) {
    let context = Box::into_raw(Box::new(Call {
        id,
        results: results.clone(),
    }));
    unsafe {
        ffi::zb_call_start_cb(
            runtime,
            name.as_ptr(),
            name.len(),
            args.as_ptr(),
            args.len(),
            Some(done),
            context.cast(),
        )
    };
}

fn encode(values: &[Value]) -> Vec<u8> {
    let mut out = Vec::new();
    for value in values {
        wire::encode_value(&mut out, value);
    }
    out
}

/// Collects `count` results, then checks that no call completes twice.
fn collect(results: Receiver<(usize, Vec<u8>)>, count: usize) -> Vec<Vec<u8>> {
    let mut out: Vec<Option<Vec<u8>>> = vec![None; count];
    for _ in 0..count {
        let (id, bytes) = results
            .recv_timeout(Duration::from_secs(60))
            .expect("a call never completed");
        assert!(
            out[id].replace(bytes).is_none(),
            "call {id} completed twice"
        );
    }
    // Every sender is gone once each context has been consumed: nothing else arrives.
    assert!(results.recv_timeout(Duration::from_millis(200)).is_err());
    out.into_iter().map(Option::unwrap).collect()
}

#[test]
fn completions_run_once_for_stateless_owner_and_closed_calls() {
    let (tx, rx) = channel();
    // Stateless: may complete on this thread before zb_call_start_cb returns.
    start(0, "identity", &[], 0, &tx);
    // Malformed arguments and unknown names complete with their error.
    start(0, "identity", &[9], 1, &tx);
    start(0, "nope", &[], 2, &tx);
    // Owner-thread call.
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    start(
        runtime,
        "storage_binding",
        &encode(&[Value::U32(1)]),
        3,
        &tx,
    );
    zcashjs_bindings_native::runtime_destroy(runtime);
    // A destroyed runtime refuses the call, through the completion.
    start(
        runtime,
        "storage_binding",
        &encode(&[Value::U32(1)]),
        4,
        &tx,
    );
    // A null completion starts nothing.
    unsafe {
        ffi::zb_call_start_cb(
            0,
            "identity".as_ptr(),
            8,
            std::ptr::null(),
            0,
            None,
            std::ptr::null_mut(),
        )
    };
    drop(tx);
    let results = collect(rx, 5);
    assert_eq!(results[0][0], wire::OK);
    assert!(String::from_utf8_lossy(&results[0]).contains("zakura-native/1"));
    assert_eq!(results[1][0], wire::ERROR);
    assert_eq!(results[2][0], wire::FATAL);
    // Destroyed right after it was queued: it ran, or failed with CLOSED unrun (#376).
    let owner = String::from_utf8_lossy(&results[3]);
    assert!(
        (results[3][0] == wire::ERROR && owner.contains("STALE_HANDLE"))
            || (results[3][0] == wire::FATAL && owner.contains("CLOSED")),
        "{owner}"
    );
    assert_eq!(results[4][0], wire::FATAL);
    assert!(String::from_utf8_lossy(&results[4]).contains("CLOSED"));
}

/// Calls still queued when their runtime is destroyed complete (once each); none is lost.
/// Those the owner had not reached complete with CLOSED without running (#376).
#[test]
fn destroy_with_calls_in_flight_completes_each_once() {
    let (tx, rx) = channel();
    let runtime = zcashjs_bindings_native::runtime_create().unwrap();
    const CALLS: usize = 500;
    for id in 0..CALLS {
        start(
            runtime,
            "storage_binding",
            &encode(&[Value::U32(1)]),
            id,
            &tx,
        );
    }
    zcashjs_bindings_native::runtime_destroy(runtime);
    drop(tx);
    let closed = wire::fatal("CLOSED");
    let results = collect(rx, CALLS);
    // In order: the calls that ran before the destroy, then only refusals.
    let ran = results.iter().take_while(|r| **r != closed).count();
    for result in &results[..ran] {
        assert_eq!(result[0], wire::ERROR, "{result:?}");
    }
    for result in &results[ran..] {
        assert_eq!(*result, closed);
    }
}
