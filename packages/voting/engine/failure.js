// The engine's failure latch (#122). wasm32-wasip1-threads cannot unwind, so a Rust
// panic on any engine thread aborts it, and the engine's shared state is gone. The
// whole engine is then failed: every waiting call rejects, and later calls throw, rather
// than waiting forever on a thread that no longer exists. Close it and create another.
export function failureLatch() {
  let failure, fail;
  const failed = new Promise((_, reject) => { fail = reject; });
  failed.catch(() => {});
  return {
    /** Records the first failure; later ones are ignored. */
    trip(cause) {
      if (failure) return;
      // The trap's own text stays in `cause`: messages are fixed (#332).
      failure = engineError('WORKER_CRASHED',
        'The voting engine crashed: a panic aborts the whole engine; close it and create a new one.', cause);
      fail(failure);
    },
    /** Throws once the engine has failed. */
    check() { if (failure) throw failure; },
    /** `promise`, or the engine's failure if that comes first. */
    guard(promise) { return Promise.race([promise, failed]); },
    get failure() { return failure; },
  };
}

// The errors voting makes (#332). A local identity check, like the SDK's isZcashError: it never
// reads properties of a foreign exception. index.js and the engine entries share this module.
const votingErrors = new WeakSet();

/** Whether `value` is an error voting made: a `VotingError` with a documented `code`. */
export function isVotingError(value) {
  return typeof value === 'object' && value !== null && votingErrors.has(value);
}

/**
 * A `VotingError` carrying `code`, as the SDK's errors do. `message` is fixed package text,
 * never a supplied URL, path, server text or secret; foreign text goes in `cause` (#332).
 */
export function engineError(code, message, cause, extra) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  Object.assign(error, { name: 'VotingError', code }, extra);
  votingErrors.add(error);
  return error;
}

/** `bytes` compiled; bytes that are not WebAssembly reject with RUNTIME_UNAVAILABLE, the CompileError as cause. */
export async function compile(bytes) {
  try { return await WebAssembly.compile(bytes); } catch (error) {
    throw engineError('RUNTIME_UNAVAILABLE', 'createEngine: `wasm` is not WebAssembly.', error);
  }
}

/**
 * A createEngine failure as a VotingError: a trap while the engine starts is WORKER_CRASHED, any
 * other foreign failure RUNTIME_UNAVAILABLE, with the original as `cause`.
 */
export function startFailure(error) {
  if (isVotingError(error)) return error;
  return error instanceof WebAssembly.RuntimeError
    ? engineError('WORKER_CRASHED', 'The voting engine crashed while it started; create a new one.', error)
    : engineError('RUNTIME_UNAVAILABLE', 'createEngine: the voting engine did not start.', error);
}
