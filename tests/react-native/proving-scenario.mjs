// Runs inside the simulated React Native environment (see proving.check.js):
// downloadProvingParameters on the React Native build against the native library,
// with fetch serving the real Sapling parameters and injected faults (#67).
import './hermes-environment.mjs';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const check = (ok, label) => { if (!ok) throw Error(label); };
const params = process.env.ZAKURA_PROVING_DIR;
const real = { 'sapling-spend.params': new Uint8Array(readFileSync(join(params, 'sapling-spend.params'))),
  'sapling-output.params': new Uint8Array(readFileSync(join(params, 'sapling-output.params'))) };
// Native calls by name, to see the SDK release the proving parameters on a memory warning (#285).
const calls = [];
const transport = globalThis.__zakuraNative;
globalThis.__zakuraNative = Object.freeze({ ...transport,
  call: (runtime, name, args) => { calls.push(name); return transport.call(runtime, name, args); },
  start: (runtime, name, args) => { calls.push(name); return transport.start(runtime, name, args); } });
const sdk = await import('../../dist/react-native/index.js');
const results = {};
const directories = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'zcash-rn-proving-')); directories.push(d); return d; };
const leftovers = directory => readdirSync(directory).filter(name => name.endsWith('.part'));

// A fetch serving `bytes(name)`; streaming bodies in 1 MiB chunks unless `buffered`.
// `range: true` answers `Range: bytes=N-` with 206 and the rest; by default it is ignored.
function server({ bytes = name => real[name], status = 200, buffered = false, onChunk, range = false } = {}) {
  const requests = [], ranges = [];
  const fetch = async (url, init) => {
    const name = url.slice(url.lastIndexOf('/') + 1);
    requests.push(name);
    let body = bytes(name);
    const from = /^bytes=(\d+)-$/.exec(init?.headers?.range ?? '')?.[1];
    if (from !== undefined) ranges.push(`${name} ${from}`);
    let response = { ok: status >= 200 && status < 300, status, headers: { get: () => null } };
    if (range && from !== undefined && status === 200) {
      const total = body.length;
      body = body.subarray(Number(from));
      response = { ok: true, status: 206,
        headers: { get: key => key === 'content-range' ? `bytes ${from}-${total - 1}/${total}` : null } };
    }
    if (buffered) return { ...response, arrayBuffer: async () => body.slice().buffer };
    let at = 0;
    return { ...response, body: { getReader: () => ({
      async read() {
        init?.signal?.throwIfAborted?.();
        if (at >= body.length) return { done: true };
        const chunk = body.subarray(at, at + (1 << 20)); at += chunk.length;
        onChunk?.(name, at);
        return { done: false, value: chunk };
      },
      async cancel() {},
    }) } };
  };
  return { fetch, requests, ranges };
}
async function code(promise) { try { await promise; return 'ok'; } catch (error) { return error.code ?? error.name; } }

try {
  // Cold download, streaming, then nothing to do on a second call.
  {
    const directory = fresh(), first = server();
    await sdk.downloadProvingParameters({ directory, fetch: first.fetch });
    for (const name of Object.keys(real)) check(Buffer.compare(readFileSync(join(directory, name)), real[name]) === 0, `${name} written`);
    const second = server();
    await sdk.downloadProvingParameters({ directory, fetch: second.fetch });
    results.cold = { requests: first.requests.length, again: second.requests.length, parts: leftovers(directory).length };
  }
  // Cold download through the buffered (arrayBuffer) path.
  {
    const directory = fresh(), buffered = server({ buffered: true });
    await sdk.downloadProvingParameters({ directory, fetch: buffered.fetch });
    results.buffered = { requests: buffered.requests.length, ok: Object.keys(real).every(n => existsSync(join(directory, n))) };
  }
  // Parameters already in place (an app that bundles them): no requests at all.
  {
    const directory = fresh();
    for (const [name, bytes] of Object.entries(real)) writeFileSync(join(directory, name), bytes);
    const none = server({ bytes: () => { throw Error('fetched bundled parameters'); } });
    await sdk.downloadProvingParameters({ directory, fetch: none.fetch });
    results.bundled = { requests: none.requests.length };
  }
  // Corrupt (same length, one byte flipped), truncated and oversized downloads.
  for (const [kind, mutate] of [
    ['corrupt', bytes => { const copy = bytes.slice(); copy[copy.length >> 1] ^= 1; return copy; }],
    ['truncated', bytes => bytes.subarray(0, bytes.length - 1)],
    ['oversized', bytes => { const copy = new Uint8Array(bytes.length + 1); copy.set(bytes); return copy; }],
  ]) {
    const directory = fresh();
    const failure = await code(sdk.downloadProvingParameters({ directory, fetch: server({ bytes: name => mutate(real[name]) }).fetch }));
    results[kind] = { failure, files: readdirSync(directory).length };
  }
  // HTTP failure.
  {
    const directory = fresh();
    results.http = { failure: await code(sdk.downloadProvingParameters({ directory, fetch: server({ status: 503 }).fetch })),
      files: readdirSync(directory).length };
  }
  // Cancellation mid-download: abort after the fifth spend chunk. The prefix stays as a
  // .part file to resume from (#285), from its last 4 MiB sync point (#376).
  const interrupt = async directory => {
    const controller = new AbortController();
    const cancelled = server({ onChunk: (name, at) => { if (name === 'sapling-spend.params' && at >= 5 << 20) controller.abort(); } });
    return code(sdk.downloadProvingParameters({ directory, fetch: cancelled.fetch, signal: controller.signal }));
  };
  const part = directory => join(directory, 'sapling-spend.params.part');
  const valid = directory => Object.entries(real).every(([n, b]) => Buffer.compare(readFileSync(join(directory, n)), b) === 0);
  {
    const directory = fresh();
    const failure = await interrupt(directory);
    results.cancelled = { failure, files: readdirSync(directory), part: statSync(part(directory)).size };
  }
  // Interrupted, then resumed with a range request from the .part's synced prefix: the
  // native file_size cuts the tail written after the last 4 MiB sync (#376).
  {
    const directory = fresh();
    await interrupt(directory);
    const resumed = server({ range: true });
    await sdk.downloadProvingParameters({ directory, fetch: resumed.fetch });
    results.resumed = { requests: resumed.requests.length, ranges: resumed.ranges, valid: valid(directory), parts: leftovers(directory).length };
  }
  // A server that ignores Range (200, the whole file): the download starts over.
  {
    const directory = fresh();
    await interrupt(directory);
    const ignoring = server();
    await sdk.downloadProvingParameters({ directory, fetch: ignoring.fetch });
    results.rangeIgnored = { requests: ignoring.requests.length, ranges: ignoring.ranges.length, valid: valid(directory), parts: leftovers(directory).length };
  }
  // A .part that is not a prefix of the file fails verification once resumed, and goes.
  {
    const directory = fresh();
    writeFileSync(part(directory), real['sapling-spend.params'].subarray(0, 5 << 20).map(b => b ^ 1));
    const failure = await code(sdk.downloadProvingParameters({ directory, fetch: server({ range: true }).fetch }));
    results.stalePart = { failure, files: readdirSync(directory).length };
  }
  // Aborted while fetch is pending: its AbortError becomes ABORTED (#303); a non-signal is refused.
  {
    const directory = fresh(), controller = new AbortController();
    const pending = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort',
      () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }))));
    const download = code(sdk.downloadProvingParameters({ directory, fetch: pending, signal: controller.signal }));
    setTimeout(() => controller.abort(), 10);
    results.fetchAborted = { failure: await download, files: readdirSync(directory).length };
    results.badSignal = await code(sdk.downloadProvingParameters({ directory, fetch: pending, signal: {} }));
  }
  // A corrupt file already on disk is replaced by a verified download.
  {
    const directory = fresh();
    for (const [name, bytes] of Object.entries(real)) { const copy = bytes.slice(); copy[0] ^= 1; writeFileSync(join(directory, name), copy); }
    const repair = server();
    await sdk.downloadProvingParameters({ directory, fetch: repair.fetch });
    results.repaired = { requests: repair.requests.length,
      valid: Object.entries(real).every(([n, b]) => Buffer.compare(readFileSync(join(directory, n)), b) === 0) };
  }
  // The app's memory warning (packages/react-native raises it) releases the parameters.
  {
    const warning = globalThis[Symbol.for('@zcashlabs/zcash.js/memory-warning')];
    const unloads = () => calls.filter(name => name === 'proving_unload').length, before = unloads();
    warning?.();
    results.memoryWarning = { hook: typeof warning, unloads: unloads() - before };
  }
} finally {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  globalThis.__zakuraNativeClose?.();
}
console.log(JSON.stringify(results));
