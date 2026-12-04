// The engine's side of advance() for scripted engines (#296, #297): voting_advance (and
// voting_track_shares) starts a driver on the context's channel and returns at once;
// voting_advance_result answers nothing while it runs, then (once) what it ended with;
// voting_cancel cancels it. With `detach`, as the native engine does (#366), a cancelled
// run's voting_advance_result answers ABORTED at once while its work still finishes.
const encoder = new TextEncoder();
const frame = (status, text) => {
  if (text === undefined) return Uint8Array.of(status, 0);
  const bytes = encoder.encode(text), out = new Uint8Array(6 + bytes.length);
  out[0] = status; out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
/** The string arguments of an engine call (see packages/voting/index.js encodeArgs). */
export function strings(bytes) {
  const out = [], view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at++];
    if (tag === 0) continue;
    const n = view.getUint32(at, true); at += 4;
    if (tag === 2) out.push(new TextDecoder().decode(bytes.subarray(at, at + n)));
    if (tag !== 1) at += n;
  }
  return out;
}

/**
 * Engine answers for a driver that runs `advance(context, cancelled)` (a tracking pass runs
 * `track`): it settles with the result frame (or rejects, as an engine call that fails
 * does); `cancelled` resolves once the host calls voting_cancel. `runs` records each run's
 * channel and cancellation.
 */
export function driverCalls(advance, track = advance, { detach = false } = {}) {
  const runs = new Map();
  const start = work => args => {
    const context = JSON.parse(strings(args).at(-1));
    const run = { context, done: false, cancels: 0 };
    run.cancelled = new Promise(resolve => { run.cancel = resolve; });
    run.result = Promise.resolve().then(() => work(context, run.cancelled));
    run.result.then(() => { run.done = true; }, () => { run.done = true; });
    runs.set(context.channel, run);
    return frame(0);
  };
  return {
    runs,
    voting_advance: start(advance),
    voting_track_shares: start(track),
    voting_advance_result: args => {
      const run = runs.get(strings(args)[0]);
      if (!run) return frame(1, 'STALE_HANDLE');
      if (detach && run.cancels) {
        if (run.done) runs.delete(strings(args)[0]);
        return frame(1, 'ABORTED');
      }
      if (!run.done) return frame(0);
      runs.delete(strings(args)[0]);
      return run.result;
    },
    voting_cancel: args => {
      const run = runs.get(strings(args)[0]);
      if (run) { run.cancels++; run.cancel(); }
      return Uint8Array.of(0, 4, run && !run.done ? 1 : 0);
    },
  };
}

/**
 * voting_host_next's answer for one request (#346): a u32 LE length, the request's JSON
 * metadata, then its body's bytes, as one bytes value.
 */
export function hostRequest(meta, body = new Uint8Array()) {
  const json = encoder.encode(JSON.stringify(meta)), size = 4 + json.length + body.length;
  const out = new Uint8Array(6 + size), view = new DataView(out.buffer);
  out[1] = 3; view.setUint32(2, size, true); view.setUint32(6, json.length, true);
  out.set(json, 10); out.set(body, 10 + json.length);
  return out;
}

/** Every argument of an engine call: numbers, strings, bytes, and null for none. */
export function decodeArgs(bytes) {
  const out = [], view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), text = new TextDecoder();
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at++];
    if (tag === 0) { out.push(null); continue; }
    const n = view.getUint32(at, true); at += 4;
    if (tag === 1) out.push(n);
    else { const chunk = bytes.slice(at, at + n); at += n; out.push(tag === 2 ? text.decode(chunk) : chunk); }
  }
  return out;
}
