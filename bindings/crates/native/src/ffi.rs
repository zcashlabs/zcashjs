//! C ABI. All buffers returned to the caller must be released with `zb_buffer_free`.
use crate::{runtime, wire};
use std::ffi::c_void;
use std::slice;
use zeroize::Zeroize;

#[repr(C)]
pub struct ZbBuffer {
    pub ptr: *mut u8,
    pub len: usize,
}

pub(crate) fn buffer(mut bytes: Vec<u8>) -> ZbBuffer {
    // `into_boxed_slice` would reallocate a vector with spare capacity, freeing the old
    // allocation unwiped: copy it into an exact one and wipe the original instead (#349).
    let boxed: Box<[u8]> = if bytes.capacity() == bytes.len() {
        bytes.into_boxed_slice()
    } else {
        let exact = Box::from(bytes.as_slice());
        bytes.zeroize();
        exact
    };
    let len = boxed.len();
    ZbBuffer {
        ptr: Box::into_raw(boxed) as *mut u8,
        len,
    }
}

/// Wipes the buffer, then frees it: results can hold exported keys, PCZTs and hotkey
/// secrets. The wipe is `zeroize`'s volatile writes, which the optimizer must keep; plain
/// stores right before the free were removed as dead (#349). `cargo xtask build-mobile`
/// checks the built libraries still wipe here.
///
/// # Safety
/// `buffer` must come from this library and be freed once. A null `ptr` is ignored.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn zb_buffer_free(buffer: ZbBuffer) {
    if buffer.ptr.is_null() {
        return;
    }
    let mut boxed =
        unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(buffer.ptr, buffer.len)) };
    boxed.zeroize();
}

#[unsafe(no_mangle)]
pub extern "C" fn zb_abi_version() -> u32 {
    crate::ABI_VERSION
}

/// Create a runtime (one owner thread with its own wallet domain). 0 on failure.
#[unsafe(no_mangle)]
pub extern "C" fn zb_runtime_create() -> u64 {
    runtime::create().unwrap_or(0)
}

/// Stop a runtime: the call it is running finishes, calls still queued fail with CLOSED,
/// then its databases close and release their directories.
#[unsafe(no_mangle)]
pub extern "C" fn zb_runtime_destroy(runtime: u64) {
    runtime::destroy(runtime)
}

/// Open a session (#350): one per JavaScript runtime that uses this library. 0 when
/// too many are open. Calls started for it, the runtimes it creates and the state they
/// leave (gRPC calls, native objects, voting drivers) are released by
/// `zb_session_close`, which the React Native host calls when its JS runtime goes away
/// (a bundle reload), since that JavaScript never releases them itself.
#[unsafe(no_mangle)]
pub extern "C" fn zb_session_open() -> u64 {
    crate::session::open().unwrap_or(0)
}

/// Close a session: destroy its runtimes (as `zb_runtime_destroy`), cancel its gRPC
/// calls, free its native objects, cancel its voting drivers and drop their outcomes.
/// Its later calls fail with CLOSED. Idempotent; 0 is ignored.
#[unsafe(no_mangle)]
pub extern "C" fn zb_session_close(session: u64) {
    crate::session::close(session)
}

/// `zb_runtime_create` for `session`: closing the session destroys the runtime.
#[unsafe(no_mangle)]
pub extern "C" fn zb_session_runtime_create(session: u64) -> u64 {
    runtime::create_in(session).unwrap_or(0)
}

/// The bytes at `ptr`, or None for a pointer `slice::from_raw_parts` must not take:
/// null (or misaligned, impossible for bytes) with a nonzero length, or a length past
/// `isize::MAX`. An empty input may be null (#285).
///
/// # Safety
/// A non-null `ptr` must point to `len` readable bytes.
unsafe fn input<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        Some(&[])
    } else if ptr.is_null() || len > isize::MAX as usize {
        None
    } else {
        Some(unsafe { slice::from_raw_parts(ptr, len) })
    }
}

/// Start a call. `runtime` 0 runs stateless functions on the calling thread, except
/// network and file calls, which finish on their own threads. Returns a ticket
/// (0 if the ticket table is full, in which case the result is unavailable). A null
/// `name` or `args` with a nonzero length is refused with INVALID_ARGUMENT.
///
/// # Safety
/// `name`/`args` must be null with a zero length, or point to `name_len`/`args_len`
/// readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn zb_call_start(
    runtime: u64,
    name: *const u8,
    name_len: usize,
    args: *const u8,
    args_len: usize,
) -> u64 {
    let (runtime, name, args) = unsafe { request(runtime, name, name_len, args, args_len) };
    runtime::start(runtime, name, args)
}

/// Receives the result of a `zb_call_start_cb` call; the callee owns `result`.
pub type ZbCompletion = unsafe extern "C" fn(context: *mut c_void, result: ZbBuffer);

/// The caller's completion context, handed back on whichever thread finishes the call.
struct Context(*mut c_void);
// The caller promises (see `zb_call_start_cb`) that its context may be used from any thread.
unsafe impl Send for Context {}
impl Context {
    fn get(&self) -> *mut c_void {
        self.0
    }
}

/// Start a call that completes through `done` instead of a ticket (#284): `done` runs
/// exactly once with `context` and the result, on the thread that finishes the call
/// (an owner thread, a gRPC thread, or the caller's own thread before this returns),
/// also when the runtime is destroyed first. No thread waits for the result. A null
/// `done` starts nothing.
///
/// # Safety
/// As for `zb_call_start`; `done` must be safe to call from any thread with `context`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn zb_call_start_cb(
    runtime: u64,
    name: *const u8,
    name_len: usize,
    args: *const u8,
    args_len: usize,
    done: Option<ZbCompletion>,
    context: *mut c_void,
) {
    let Some(done) = done else { return };
    let context = Context(context);
    let completion: runtime::Completion =
        Box::new(move |bytes| unsafe { done(context.get(), buffer(bytes)) });
    let (runtime, name, args) = unsafe { request(runtime, name, name_len, args, args_len) };
    runtime::start_with(runtime, name, args, Some(completion));
}

/// `zb_call_start_cb` as a call of `session` (#350): on runtime 0, what the call leaves
/// belongs to the session. A closed session's call completes with CLOSED.
///
/// # Safety
/// As for `zb_call_start_cb`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn zb_session_call_start_cb(
    session: u64,
    runtime: u64,
    name: *const u8,
    name_len: usize,
    args: *const u8,
    args_len: usize,
    done: Option<ZbCompletion>,
    context: *mut c_void,
) {
    let Some(done) = done else { return };
    let context = Context(context);
    let completion: runtime::Completion =
        Box::new(move |bytes| unsafe { done(context.get(), buffer(bytes)) });
    let (runtime, name, args) = unsafe { request(runtime, name, name_len, args, args_len) };
    runtime::start_in(session, runtime, name, args, Some(completion));
}

/// `zb_call` as a call of `session` (#350). Like `zb_call`, it refuses (unrun, with a
/// fatal METHOD_NOT_SUPPORTED) a call that would block the caller on another thread: a
/// runtime's call, `grpc_next`, `voting_fetch`, `voting_wait`, or a file or
/// proving-parameter call (#376, #428). Start those
/// with `zb_session_call_start_cb`.
///
/// # Safety
/// As for `zb_call_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn zb_session_call(
    session: u64,
    runtime: u64,
    name: *const u8,
    name_len: usize,
    args: *const u8,
    args_len: usize,
) -> ZbBuffer {
    let (runtime, name, args) = unsafe { request(runtime, name, name_len, args, args_len) };
    if runtime != 0 || runtime::deferred(&name) {
        return buffer(wire::fatal("METHOD_NOT_SUPPORTED"));
    }
    buffer(runtime::wait(runtime::start_in(
        session, 0, name, args, None,
    )))
}

/// Decode a call request. A null or oversized pointer, a bad name or a bad argument
/// encoding is the caller's input error, not a lost call (#125, #285): it becomes a
/// stateless call that reports it.
///
/// # Safety
/// As for `zb_call_start`.
unsafe fn request(
    runtime: u64,
    name: *const u8,
    name_len: usize,
    args: *const u8,
    args_len: usize,
) -> (u64, String, wire::Args) {
    let invalid = |code: &str| {
        (
            0,
            "__invalid".into(),
            wire::Args(vec![wire::Value::Str(code.into())]),
        )
    };
    let (Some(name), Some(bytes)) = (unsafe { input(name, name_len) }, unsafe {
        input(args, args_len)
    }) else {
        return invalid("INVALID_ARGUMENT");
    };
    let Ok(name) = std::str::from_utf8(name) else {
        return invalid("INVALID_ARGUMENT");
    };
    match wire::decode_args(bytes) {
        Ok(values) => (runtime, name.to_owned(), wire::Args(values)),
        Err(code) => invalid(code),
    }
}

/// Block until the call completes and take its result.
#[unsafe(no_mangle)]
pub extern "C" fn zb_call_wait(ticket: u64) -> ZbBuffer {
    buffer(runtime::wait(ticket))
}

/// Take the result if ready; otherwise a one-byte PENDING (3) buffer.
#[unsafe(no_mangle)]
pub extern "C" fn zb_call_poll(ticket: u64) -> ZbBuffer {
    buffer(runtime::poll(ticket))
}

/// Run a call that completes on the calling thread and return its result: a runtime-0
/// stateless call other than the network and file calls. Anything else (a runtime's
/// call, `grpc_next`, `voting_fetch`, `voting_wait`, a file or proving-parameter call)
/// would block the caller on another
/// thread, so it is refused with a fatal METHOD_NOT_SUPPORTED without running (#376):
/// start it with `zb_call_start` or `zb_call_start_cb`.
///
/// # Safety
/// As for `zb_call_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn zb_call(
    runtime: u64,
    name: *const u8,
    name_len: usize,
    args: *const u8,
    args_len: usize,
) -> ZbBuffer {
    let (runtime, name, args) = unsafe { request(runtime, name, name_len, args, args_len) };
    if runtime != 0 || runtime::deferred(&name) {
        return buffer(wire::fatal("METHOD_NOT_SUPPORTED"));
    }
    buffer(runtime::wait(runtime::start(0, name, args)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ptr::null;

    #[test]
    fn null_and_oversized_inputs_are_refused() {
        let invalid = wire::error("INVALID_ARGUMENT");
        let name = b"identity".as_ptr();
        let wait = runtime::wait;
        unsafe {
            assert_eq!(wait(zb_call_start(0, null(), 8, null(), 0)), invalid);
            assert_eq!(wait(zb_call_start(0, name, 8, null(), 3)), invalid);
            assert_eq!(wait(zb_call_start(0, name, usize::MAX, null(), 0)), invalid);
            assert_eq!(wait(zb_call_start(0, name, 8, name, usize::MAX)), invalid);
            assert_eq!(
                wait(zb_call_start(0, b"\xff".as_ptr(), 1, null(), 0)),
                invalid
            );
            // Empty inputs may be null: no arguments, or an (unknown) empty name.
            assert_eq!(wait(zb_call_start(0, name, 8, null(), 0))[0], wire::OK);
            assert_eq!(wait(zb_call_start(0, null(), 0, null(), 0))[0], wire::FATAL);
        }
    }

    fn take(result: ZbBuffer) -> Vec<u8> {
        let bytes = unsafe { slice::from_raw_parts(result.ptr, result.len) }.to_vec();
        unsafe { zb_buffer_free(result) };
        bytes
    }

    /// The blocking `zb_call` runs only calls that finish on the calling thread; one that
    /// would wait on an owner, the gRPC thread or the file worker is refused unrun (#376).
    #[test]
    fn the_blocking_call_refuses_calls_that_finish_elsewhere() {
        let refused = wire::fatal("METHOD_NOT_SUPPORTED");
        let call = |runtime: u64, name: &str, args: &[wire::Value]| {
            let mut bytes = Vec::new();
            for value in args {
                wire::encode_value(&mut bytes, value);
            }
            take(unsafe {
                zb_call(
                    runtime,
                    name.as_ptr(),
                    name.len(),
                    bytes.as_ptr(),
                    bytes.len(),
                )
            })
        };
        assert_eq!(call(0, "identity", &[])[0], wire::OK);
        let path = wire::Value::Str("/nonexistent/zakura/sapling-spend.params".into());
        for name in ["file_size", "file_sha256", "file_remove"] {
            assert_eq!(
                call(0, name, std::slice::from_ref(&path)),
                refused,
                "{name}"
            );
        }
        assert_eq!(call(0, "grpc_next", &[wire::Value::U32(1)]), refused);
        #[cfg(feature = "voting")]
        {
            let fetch = [
                wire::Value::Str("ffi-fetch".into()),
                wire::Value::Str("http://127.0.0.1:9/".into()),
                wire::Value::U32(1000),
            ];
            assert_eq!(call(0, "voting_fetch", &fetch), refused);
            let wait = [wire::Value::Str("ffi-no-run".into()), wire::Value::U32(0)];
            assert_eq!(call(0, "voting_wait", &wait), refused);
            assert_eq!(
                runtime::wait(runtime::start(
                    0,
                    "voting_wait".into(),
                    wire::Args(wait.to_vec())
                )),
                wire::ok(wire::Value::None)
            );
        }
        let runtime = runtime::create().unwrap();
        assert_eq!(call(runtime, "identity", &[]), refused);
        // Started rather than called, the same calls run.
        assert_eq!(
            runtime::wait(runtime::start(
                runtime,
                "identity".into(),
                wire::Args(vec![])
            ))[0],
            wire::OK
        );
        assert_eq!(
            runtime::wait(runtime::start(
                0,
                "file_size".into(),
                wire::Args(vec![path])
            )),
            wire::ok(wire::Value::None)
        );
        runtime::destroy(runtime);
    }
}
