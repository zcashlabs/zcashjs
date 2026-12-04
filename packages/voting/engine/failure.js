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
      failure = new Error(`voting engine crashed: ${cause?.message ?? cause ?? 'an engine thread failed'}. `
        + 'A panic aborts the whole engine; close it and create a new one.', { cause });
      failure.code = 'WORKER_CRASHED';
      fail(failure);
    },
    /** Throws once the engine has failed. */
    check() { if (failure) throw failure; },
    /** `promise`, or the engine's failure if that comes first. */
    guard(promise) { return Promise.race([promise, failed]); },
    get failure() { return failure; },
  };
}

/** An engine error carrying `code`, as the SDK's errors do. */
export function engineError(code, message) {
  return Object.assign(new Error(message), { code });
}
