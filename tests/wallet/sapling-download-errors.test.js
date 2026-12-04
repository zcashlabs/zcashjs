// Every way a proving-parameter download can fail comes out as a documented ZcashError
// (#378): a fetch that rejects, a body that breaks mid-stream, an HTTP status, a short or
// corrupt body, and a file that cannot be written, on Node's files and on files that fail
// the way the React Native native library does (string tags).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { downloadProvingParameters, downloadedProving, isZcashError, packagedProving } from '@zcashlabs/zcash.js';
import { downloadParameters } from '../../dist/src/runtime/sapling-parameters.js';
import { ProvingAssets, provingOptions, saplingAssets } from '../../dist/src/wallet/proving-assets.js';

const proving = resolve(import.meta.dirname, '../../.cache/proving');
const real = Object.fromEntries(saplingAssets.map(asset => [asset.assetId, readFileSync(join(proving, asset.assetId))]));
const [spend] = saplingAssets;
const baseUrl = 'http://127.0.0.1:9/';

const directory = async t => {
  const path = await mkdtemp(join(tmpdir(), 'zcash-sapling-errors-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};

/** The settled error's public fields, after checking it is the SDK's own. */
async function failure(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(isZcashError(error), `not a ZcashError: ${error?.name}: ${error?.message}`);
    assert.equal(error.name, 'ZcashError');
    assert.equal(error.cause, undefined);
    const { code, stage, recovery, retryable, detail } = error;
    return { code, stage, recovery, retryable, detail };
  }
  assert.fail('resolved');
}
const networkError = { code: 'ASSET_UNAVAILABLE', stage: 'proving', recovery: 'none', retryable: true, detail: 'NETWORK_ERROR' };
const fileError = { code: 'ASSET_UNAVAILABLE', stage: 'proving', recovery: 'configure', retryable: false, detail: 'FILE_ERROR' };
const integrity = detail => ({ code: 'ASSET_INTEGRITY', stage: 'proving', recovery: 'configure', retryable: false, detail });
const http = transient => ({ code: 'ASSET_UNAVAILABLE', stage: 'proving', recovery: transient ? 'none' : 'configure',
  retryable: transient, detail: 'HTTP_STATUS' });

// A response streaming `bytes`, which errors with `error` after `breakAt` bytes if given.
function streamed(bytes, { status = 200, breakAt, error = new TypeError('terminated') } = {}) {
  let at = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (breakAt !== undefined && at >= breakAt) return controller.error(error);
      if (at >= bytes.length) return controller.close();
      const end = Math.min(at + (1 << 20), bytes.length, breakAt ?? Infinity);
      controller.enqueue(new Uint8Array(bytes.subarray(at, end)));
      at = end;
    },
  }, { highWaterMark: 0 }), { status });
}
const serving = (respond = name => streamed(real[name])) => async url => respond(url.slice(url.lastIndexOf('/') + 1));

test('a fetch that rejects is ASSET_UNAVAILABLE / NETWORK_ERROR, retryable, leaving nothing', async t => {
  for (const thrown of [new TypeError('fetch failed'), new Error('fetch failed: Could not connect to the server.'),
    'offline', undefined]) {
    const folder = await directory(t);
    assert.deepEqual(await failure(downloadProvingParameters({ directory: folder, baseUrl,
      fetch: async () => { throw thrown; } })), networkError);
    assert.deepEqual(await readdir(folder), []);
  }
  // A fetch that throws instead of rejecting.
  const folder = await directory(t);
  assert.deepEqual(await failure(downloadProvingParameters({ directory: folder, baseUrl,
    fetch: () => { throw new TypeError('Network request failed'); } })), networkError);
});

test('a connection refused by the real global fetch is NETWORK_ERROR', async t => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(done => server.close(done));
  const folder = await directory(t);
  assert.deepEqual(await failure(downloadProvingParameters({ directory: folder, baseUrl: `http://127.0.0.1:${port}/` })),
    networkError);
  // The same through a proof's downloadedProving options.
  const assets = new ProvingAssets(provingOptions(downloadedProving({ directory: folder, baseUrl: `http://127.0.0.1:${port}/` })));
  try {
    assert.deepEqual(await failure(assets.sapling()), networkError);
  } finally { await assets.close(); }
});

test('a body that breaks mid-stream is NETWORK_ERROR and keeps the .part to resume', async t => {
  const folder = await directory(t);
  assert.deepEqual(await failure(downloadProvingParameters({ directory: folder, baseUrl,
    fetch: serving(name => streamed(real[name], { breakAt: 3 << 20 })) })), networkError);
  assert.deepEqual(await readdir(folder), [`${spend.assetId}.part`]);
  assert.equal((await stat(join(folder, `${spend.assetId}.part`))).size, 3 << 20);
  // A real server that drops the connection mid-body.
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-length': spend.byteLength });
    response.write(real[spend.assetId].subarray(0, 1 << 20), () => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const other = await directory(t);
  assert.deepEqual(await failure(downloadProvingParameters({ directory: other,
    baseUrl: `http://127.0.0.1:${server.address().port}/` })), networkError);
  // arrayBuffer() rejecting on a fetch that cannot stream.
  const buffered = await directory(t);
  assert.deepEqual(await failure(downloadProvingParameters({ directory: buffered, baseUrl,
    fetch: async () => ({ ok: true, status: 200, headers: new Headers(), body: null,
      arrayBuffer: () => Promise.reject(new TypeError('Network request failed')) }) })), networkError);
  // The kept .part resumes once the network is back.
  await downloadProvingParameters({ directory: folder, baseUrl, fetch: serving() });
  assert.deepEqual((await readdir(folder)).sort(), saplingAssets.map(asset => asset.assetId).sort());
});

test('an HTTP error is HTTP_STATUS: transient statuses retryable, others to configure', async t => {
  for (const [status, transient] of [[503, true], [500, true], [429, true], [408, true], [404, false], [403, false],
    [410, false]]) {
    const folder = await directory(t);
    assert.deepEqual(await failure(downloadProvingParameters({ directory: folder, baseUrl,
      fetch: async () => new Response(null, { status }) })), http(transient), String(status));
    assert.deepEqual(await readdir(folder), [], String(status));
  }
  // A resume refused with an error status.
  const folder = await directory(t);
  await writeFile(join(folder, `${spend.assetId}.part`), real[spend.assetId].subarray(0, 100));
  assert.deepEqual(await failure(downloadProvingParameters({ directory: folder, baseUrl,
    fetch: async () => new Response(null, { status: 502 }) })), http(true));
});

test('a short, long or corrupt body is ASSET_INTEGRITY with its detail, deleting the bytes', async t => {
  for (const [label, mutate, detail] of [
    ['short', bytes => bytes.subarray(0, bytes.length - 1), 'SIZE_MISMATCH'],
    ['empty', () => Buffer.alloc(0), 'SIZE_MISMATCH'],
    ['long', bytes => Buffer.concat([bytes, Buffer.from([0])]), 'SIZE_MISMATCH'],
    ['corrupt', bytes => { const copy = Buffer.from(bytes); copy[copy.length >> 1] ^= 1; return copy; }, 'DIGEST_MISMATCH'],
  ]) {
    const folder = await directory(t);
    assert.deepEqual(await failure(downloadProvingParameters({ directory: folder, baseUrl,
      fetch: serving(name => streamed(mutate(real[name]))) })), integrity(detail), label);
    assert.deepEqual(await readdir(folder), [], label);
  }
});

test('a parameter directory that cannot be written is FILE_ERROR', async t => {
  // The directory is a file: node:fs fails with ENOTDIR.
  const parent = await directory(t);
  const file = join(parent, 'not-a-directory');
  await writeFile(file, '');
  assert.deepEqual(await failure(downloadProvingParameters({ directory: file, baseUrl, fetch: serving() })), fileError);
  // A read-only directory (root ignores the mode).
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const folder = await directory(t);
    await chmod(folder, 0o500);
    try {
      assert.deepEqual(await failure(downloadProvingParameters({ directory: folder, baseUrl, fetch: serving() })), fileError);
    } finally { await chmod(folder, 0o700); }
  }
});

// Files that fail the way the native library does: Err(String) arrives as a string tag,
// a trap as an Error.
function memoryFiles({ fail = {} } = {}) {
  const files = new Map();
  const call = (name, run) => async (...args) => {
    if (fail[name]) throw fail[name];
    return run(...args);
  };
  return {
    files,
    size: call('size', path => files.get(path)?.length),
    sha256: call('sha256', path => {
      if (!files.has(path)) throw 'ASSET_UNAVAILABLE';
      return createHash('sha256').update(files.get(path)).digest('hex');
    }),
    append: call('append', (path, bytes) => { files.set(path, Buffer.concat([files.get(path) ?? Buffer.alloc(0), bytes])); }),
    remove: call('remove', path => { files.delete(path); }),
    commit: call('commit', (from, to) => { files.set(to, files.get(from)); files.delete(from); }),
  };
}

test('native file failures (string tags, traps) are FILE_ERROR; the SDK\'s own errors pass', async () => {
  const fetch = serving();
  for (const [name, thrown] of [['append', 'STORAGE_ERROR'], ['commit', 'STORAGE_ERROR'], ['size', 'STORAGE_ERROR'],
    ['sha256', 'ASSET_INTEGRITY'], ['append', new Error('RUNTIME_PANIC')], ['size', 'RESOURCE_LIMIT']]) {
    const files = memoryFiles({ fail: { [name]: thrown } });
    assert.deepEqual(await failure(downloadParameters(files, '/params', { fetch, baseUrl })), fileError, `${name} ${thrown}`);
  }
  // A missing native module (the SDK's RUNTIME_UNAVAILABLE) is not relabelled.
  const { failure: sdkFailure } = await import('../../dist/src/errors.js');
  const missing = sdkFailure('RUNTIME_UNAVAILABLE', 'runtime', 'configure', 'Not installed.');
  const files = memoryFiles({ fail: { size: missing } });
  await assert.rejects(downloadParameters(files, '/params', { fetch, baseUrl }), error => error === missing);
  // A failed cleanup after bad bytes still reports the integrity failure.
  const cleanup = memoryFiles({ fail: { remove: 'STORAGE_ERROR' } });
  assert.deepEqual(await failure(downloadParameters(cleanup, '/params',
    { fetch: serving(name => streamed(real[name].subarray(1))), baseUrl })), integrity('SIZE_MISMATCH'));
  // And the in-memory files download both parameters when nothing fails.
  const working = memoryFiles();
  await downloadParameters(working, '/params', { fetch, baseUrl });
  assert.deepEqual([...working.files.keys()].sort(), saplingAssets.map(asset => `/params/${asset.assetId}`).sort());
});

test('an abort is still ABORTED, not a network error', async t => {
  const folder = await directory(t);
  const controller = new AbortController();
  const download = downloadProvingParameters({ directory: folder, baseUrl, signal: controller.signal,
    fetch: (url, init) => new Promise((_, reject) => {
      if (init.signal.aborted) reject(new TypeError('fetch failed'));
      init.signal.addEventListener('abort', () => reject(new TypeError('fetch failed')));
    }) });
  controller.abort();
  assert.deepEqual(await failure(download), { code: 'ABORTED', stage: 'proving', recovery: 'none', retryable: false,
    detail: undefined });
});

test('packaged parameters over http that cannot be fetched are NETWORK_ERROR', async () => {
  const files = Object.fromEntries(saplingAssets.map(asset => [asset.assetId,
    { url: `${baseUrl}${asset.assetId}`, sha256: asset.sha256, byteLength: asset.byteLength }]));
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  try {
    const assets = new ProvingAssets(provingOptions(packagedProving({ files })));
    try {
      assert.deepEqual(await failure(assets.sapling()), networkError);
    } finally { await assets.close(); }
  } finally { globalThis.fetch = original; }
});

test('packaged parameters over http answered with an error status are HTTP_STATUS, retryable by status', async () => {
  const files = Object.fromEntries(saplingAssets.map(asset => [asset.assetId,
    { url: `${baseUrl}${asset.assetId}`, sha256: asset.sha256, byteLength: asset.byteLength }]));
  const original = globalThis.fetch;
  try {
    for (const [status, transient] of [[503, true], [429, true], [408, true], [404, false], [403, false]]) {
      globalThis.fetch = async () => new Response(null, { status });
      const assets = new ProvingAssets(provingOptions(packagedProving({ files })));
      try {
        assert.deepEqual(await failure(assets.sapling()), http(transient), String(status));
      } finally { await assets.close(); }
    }
  } finally { globalThis.fetch = original; }
});
