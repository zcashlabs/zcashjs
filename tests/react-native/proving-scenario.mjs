// Runs inside the simulated React Native environment (see proving.check.js):
// downloadProvingParameters on the React Native build against the native library,
// with fetch serving the real Sapling parameters and injected faults (#67).
import './hermes-environment.mjs';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const check = (ok, label) => { if (!ok) throw Error(label); };
const params = process.env.ZAKURA_PROVING_DIR;
const real = { 'sapling-spend.params': new Uint8Array(readFileSync(join(params, 'sapling-spend.params'))),
  'sapling-output.params': new Uint8Array(readFileSync(join(params, 'sapling-output.params'))) };
const sdk = await import('../../dist/react-native/index.js');
const results = {};
const directories = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'zcash-rn-proving-')); directories.push(d); return d; };
const leftovers = directory => readdirSync(directory).filter(name => name.endsWith('.part'));

// A fetch serving `bytes(name)`; streaming bodies in 1 MiB chunks unless `buffered`.
function server({ bytes = name => real[name], status = 200, buffered = false, onChunk } = {}) {
  const requests = [];
  const fetch = async (url, init) => {
    const name = url.slice(url.lastIndexOf('/') + 1);
    requests.push(name);
    const body = bytes(name);
    const response = { ok: status >= 200 && status < 300, status };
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
  return { fetch, requests };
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
  // Cancellation mid-download: abort after the first spend chunk.
  {
    const directory = fresh(), controller = new AbortController();
    const cancelled = server({ onChunk: (name, at) => { if (name === 'sapling-spend.params' && at >= 1 << 20) controller.abort(); } });
    const failure = await code(sdk.downloadProvingParameters({ directory, fetch: cancelled.fetch, signal: controller.signal }));
    results.cancelled = { failure, files: readdirSync(directory).length };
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
} finally {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  globalThis.__zakuraNativeClose?.();
}
console.log(JSON.stringify(results));
