//! Secrets are wiped before their memory is freed (#349).
//!
//! A global allocator watches what this thread frees while a test arms it, and counts
//! freed blocks that still hold a canary. This finds a path that frees a secret without
//! wiping it at all (a decode error, a reallocation, a result with spare capacity). It
//! cannot see the optimizer drop a wipe: built here, even at opt-level 3, the plain
//! zeroing loops this replaced still pass, as the optimizer keeps their stores. That part
//! is checked on the shipped libraries, where fat LTO lets LLVM drop them as dead:
//! `cargo xtask build-mobile` disassembles `zb_buffer_free` and fails without a zero
//! store (`check_wipe`).
use crate::wire::{self, Args, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

const CANARY: &[u8; 16] = b"zb-secret-canary";

struct Watch;

thread_local! {
    static ARMED: Cell<bool> = const { Cell::new(false) };
    static UNWIPED: Cell<usize> = const { Cell::new(0) };
}

unsafe impl GlobalAlloc for Watch {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if ARMED.try_with(Cell::get).unwrap_or(false) {
            let block = unsafe { std::slice::from_raw_parts(ptr, layout.size()) };
            if block.windows(CANARY.len()).any(|w| w == CANARY) {
                let _ = UNWIPED.try_with(|n| n.set(n.get() + 1));
            }
        }
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        // A move to a new block frees the old one: watch it like `dealloc`.
        let new = unsafe { self.alloc(Layout::from_size_align_unchecked(size, layout.align())) };
        if !new.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(ptr, new, layout.size().min(size));
                self.dealloc(ptr, layout);
            }
        }
        new
    }
}

#[global_allocator]
static WATCH: Watch = Watch;

/// Runs `f` armed; the number of freed blocks that still held the canary.
fn unwiped(f: impl FnOnce()) -> usize {
    UNWIPED.with(|n| n.set(0));
    ARMED.with(|a| a.set(true));
    f();
    ARMED.with(|a| a.set(false));
    UNWIPED.with(Cell::get)
}

fn secret(extra: &[u8]) -> Vec<u8> {
    let mut bytes = CANARY.repeat(4);
    bytes.extend_from_slice(extra);
    bytes
}

fn encoded(values: &[Value]) -> Vec<u8> {
    let mut out = Vec::new();
    values.iter().for_each(|v| wire::encode_value(&mut out, v));
    out
}

#[test]
fn the_watch_sees_an_unwiped_free() {
    // The check itself: a block freed with the canary in it is counted.
    let bytes = std::hint::black_box(secret(&[]));
    assert_eq!(unwiped(|| drop(bytes)), 1);
}

#[test]
fn result_buffers_are_wiped_when_freed() {
    use crate::ffi::{zb_buffer_free, zb_call};
    // `__invalid` answers with its argument: a result holding the canary.
    let name = b"__invalid";
    let args = encoded(&[Value::Str(String::from_utf8(secret(&[])).unwrap())]);
    let result = unsafe { zb_call(0, name.as_ptr(), name.len(), args.as_ptr(), args.len()) };
    let held = unsafe { std::slice::from_raw_parts(result.ptr, result.len) };
    assert!(held.windows(CANARY.len()).any(|w| w == CANARY));
    assert_eq!(unwiped(|| unsafe { zb_buffer_free(result) }), 0);
}

#[test]
fn a_result_with_spare_capacity_is_handed_out_without_an_unwiped_copy() {
    let mut bytes = Vec::with_capacity(4096);
    bytes.extend_from_slice(&secret(&[]));
    let buffer = std::cell::Cell::new(None);
    assert_eq!(unwiped(|| buffer.set(Some(crate::ffi::buffer(bytes)))), 0);
    assert_eq!(
        unwiped(|| unsafe { crate::ffi::zb_buffer_free(buffer.take().unwrap()) }),
        0
    );
}

#[test]
fn arguments_and_results_are_wiped_when_dropped() {
    let text = String::from_utf8(secret(&[])).unwrap();
    let args = Args(vec![Value::Bytes(secret(&[])), Value::Str(text.clone())]);
    assert_eq!(unwiped(|| drop(args)), 0);
    // A result value is wiped once encoded; the encoding is the caller's.
    let out = std::cell::Cell::new(Vec::new());
    assert_eq!(unwiped(|| out.set(wire::ok(Value::Str(text)))), 0);
    let out = out.take();
    assert!(out.windows(CANARY.len()).any(|w| w == CANARY));
    // Allocated at its exact size: no smaller copy was freed as it grew, and `ffi`
    // hands it out without reallocating.
    assert_eq!(out.capacity(), out.len());
    for value in [
        Value::None,
        Value::U32(7),
        Value::Bool(true),
        Value::Handle(9),
    ] {
        let out = wire::ok(value);
        assert_eq!(out.capacity(), out.len());
    }
}

#[test]
fn malformed_arguments_wipe_what_they_decoded() {
    // Two decoded values, then an unknown tag.
    let mut input = encoded(&[
        Value::Str(String::from_utf8(secret(&[])).unwrap()),
        Value::Bytes(secret(&[])),
    ]);
    input.push(9);
    assert_eq!(unwiped(|| assert!(wire::decode_args(&input).is_err())), 0);
    // A string that is not UTF-8.
    let mut input = encoded(&[Value::Bytes(secret(&[0xff]))]);
    input[0] = 2;
    assert_eq!(unwiped(|| assert!(wire::decode_args(&input).is_err())), 0);
}

#[test]
fn storage_keys_are_wiped_when_dropped() {
    let master = secret(&[]);
    let keys = std::sync::Arc::new(crate::vfs::Keys::new(&master[..32]).unwrap());
    assert_eq!(unwiped(|| drop(keys)), 0);
    // A key of the wrong length is refused, and wiped.
    let key = secret(&[]);
    let refused = std::cell::Cell::new(None);
    assert_eq!(
        unwiped(|| refused.set(Some(crate::storage::open(
            "/nonexistent/zakura-wipe-test",
            "",
            &[],
            &[],
            Some(key),
        )))),
        0
    );
    assert_eq!(refused.take().unwrap(), Err("INVALID_ARGUMENT".into()));
}
