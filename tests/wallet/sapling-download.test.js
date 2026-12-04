// Sapling parameters fetched on first use on Node (#275): from a local HTTP server, never
// the network; verified against the pinned SHA-256s, resumed with a range request (#285),
// cancelled as ABORTED (#303), and cached in a directory that later wallets read offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { downloadProvingParameters, downloadedProving } from '@zcashlabs/zcash.js';
import { packageProving } from '../../dist/src/runtime/package-proving.js';
import { ProvingAssets, provingOptions, saplingAssets } from '../../dist/src/wallet/proving-assets.js';

const proving = resolve(import.meta.dirname, '../../.cache/proving');
const real = Object.fromEntries(saplingAssets.map(asset => [asset.assetId, readFileSync(join(proving, asset.assetId))]));
const [spend, output] = saplingAssets;

// Serves `bytes(name)` in 1 MiB chunks, honouring Range unless `ignoreRange`.
async function serve(t, { bytes = name => real[name], status = 200, ignoreRange = false } = {}) {
  const requests = [], ranges = [];
  const server = createServer(async (request, response) => {
    const name = request.url.slice(1);
    requests.push(name);
    if (status !== 200) return response.writeHead(status).end();
    const body = bytes(name);
    if (!body) return response.writeHead(404).end();
    const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? '');
    let start = 0;
    if (range && !ignoreRange) {
      start = Number(range[1]);
      ranges.push(`${name} ${start}`);
      response.writeHead(206, { 'content-range': `bytes ${start}-${body.length - 1}/${body.length}`,
        'content-length': body.length - start });
    } else response.writeHead(200, { 'content-length': body.length });
    for (let at = start; at < body.length; at += 1 << 20) {
      if (response.destroyed) return;
      const chunk = body.subarray(at, at + (1 << 20));
      if (!response.write(chunk)) await once(response, 'drain').catch(() => { });
    }
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/`, requests, ranges };
}

// A fetch that aborts `controller` once `after` bytes went to the downloader, when it asks
// for more: the bytes it was given are written by then.
const abortingFetch = (controller, after) => async (url, init) => {
  const response = await fetch(url, init), reader = response.body.getReader();
  let seen = 0;
  return new Response(new ReadableStream({
    async pull(stream) {
      if (seen >= after) {
        controller.abort();
        return stream.error(controller.signal.reason);
      }
      const { done, value } = await reader.read();
      if (done) return stream.close();
      seen += value.length;
      stream.enqueue(value);
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 }), { status: response.status, headers: response.headers });
};

const directory = async t => {
  const path = await mkdtemp(join(tmpdir(), 'zcash-sapling-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};
const code = promise => promise.then(() => 'resolved', error => error.code);
async function load(options) {
  const assets = new ProvingAssets(provingOptions(options));
  try {
    const result = await assets.sapling();
    return [result.spend, result.output];
  } finally { await assets.close(); }
}

test('a cold download is verified, cached in its directory and read offline afterwards', async t => {
  const folder = await directory(t), server = await serve(t);
  const options = downloadedProving({ directory: folder, baseUrl: server.baseUrl });
  const [spendBytes, outputBytes] = await load(options);
  assert.ok(Buffer.from(spendBytes).equals(real[spend.assetId]));
  assert.ok(Buffer.from(outputBytes).equals(real[output.assetId]));
  // Fresh buffers the size of each file: the wallet adopts them without a copy.
  assert.equal(spendBytes.buffer.byteLength, spend.byteLength);
  assert.deepEqual(server.requests, [spend.assetId, output.assetId]);
  assert.deepEqual((await readdir(folder)).sort(), [output.assetId, spend.assetId]);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(folder, spend.assetId)).mode & 0o777, 0o600);
    assert.equal((await stat(folder)).mode & 0o077, 0);
  }
  // A second wallet finds the files and asks for nothing.
  await load(downloadedProving({ directory: folder, baseUrl: server.baseUrl }));
  assert.equal(server.requests.length, 2);
  // Two wallets proving at once download each file once.
  const shared = await directory(t), again = await serve(t);
  await Promise.all([1, 2].map(() => load(downloadedProving({ directory: shared, baseUrl: again.baseUrl }))));
  assert.deepEqual(again.requests.sort(), [output.assetId, spend.assetId]);
  // So do two downloadProvingParameters at once: run together, their appends to one
  // .part file would interleave (#350).
  const both = await directory(t), twice = await serve(t);
  await Promise.all([1, 2].map(() => downloadProvingParameters({ directory: both, baseUrl: twice.baseUrl })));
  assert.deepEqual(twice.requests.sort(), [output.assetId, spend.assetId]);
  assert.ok((await readFile(join(both, spend.assetId))).equals(real[spend.assetId]));
});

test('the default directory is $XDG_CACHE_HOME/zcash.js/sapling-params, with no request once filled', async t => {
  const cache = await directory(t);
  const saved = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  t.after(() => { if (saved === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = saved; });
  const folder = join(cache, 'zcash.js', 'sapling-params');
  await cp(proving, folder, { recursive: true, filter: source => !source.endsWith('.part') });
  t.mock.method(globalThis, 'fetch', () => { throw Error('a filled cache must not fetch'); });
  // What createWalletClient uses when `proving` is omitted.
  const [spendBytes] = await load(packageProving());
  assert.equal(spendBytes.length, spend.byteLength);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  // A damaged file is fetched again, from download.z.cash by default (here: refused).
  const bytes = await readFile(join(folder, output.assetId));
  bytes[7] ^= 1;
  await writeFile(join(folder, output.assetId), bytes);
  assert.equal(await code(load(packageProving())), 'ASSET_UNAVAILABLE');
  assert.equal(globalThis.fetch.mock.calls[0].arguments[0], `https://download.z.cash/downloads/${output.assetId}`);
});

test('corrupt, truncated, oversized and failed downloads fail closed and leave nothing behind', async t => {
  for (const [label, mutate, expected] of [
    ['corrupt', bytes => { const copy = Buffer.from(bytes); copy[copy.length >> 1] ^= 1; return copy; }, 'ASSET_INTEGRITY'],
    ['truncated', bytes => bytes.subarray(0, bytes.length - 1), 'ASSET_INTEGRITY'],
    ['oversized', bytes => Buffer.concat([bytes, Buffer.from([0])]), 'ASSET_INTEGRITY'],
  ]) {
    const folder = await directory(t), server = await serve(t, { bytes: name => mutate(real[name]) });
    assert.equal(await code(load(downloadedProving({ directory: folder, baseUrl: server.baseUrl }))), expected, label);
    assert.deepEqual(await readdir(folder), [], label);
  }
  const folder = await directory(t), server = await serve(t, { status: 503 });
  assert.equal(await code(load(downloadedProving({ directory: folder, baseUrl: server.baseUrl }))), 'ASSET_UNAVAILABLE');
  assert.deepEqual(await readdir(folder), []);
});

test('an interrupted download resumes with a range request; a server ignoring Range starts over', async t => {
  const folder = await directory(t);
  const controller = new AbortController();
  const first = await serve(t);
  assert.equal(await code(downloadProvingParameters({ directory: folder, baseUrl: first.baseUrl, signal: controller.signal,
    fetch: abortingFetch(controller, 1 << 20) })), 'ABORTED');
  assert.deepEqual(await readdir(folder), [`${spend.assetId}.part`]);
  const part = (await stat(join(folder, `${spend.assetId}.part`))).size;
  assert.ok(part > 0 && part < spend.byteLength);
  const resumed = await serve(t);
  await load(downloadedProving({ directory: folder, baseUrl: resumed.baseUrl }));
  assert.deepEqual(resumed.ranges, [`${spend.assetId} ${part}`]);
  assert.deepEqual((await readdir(folder)).sort(), [output.assetId, spend.assetId]);

  const other = await directory(t);
  await writeFile(join(other, `${spend.assetId}.part`), real[spend.assetId].subarray(0, 12345));
  const ignoring = await serve(t, { ignoreRange: true });
  await downloadProvingParameters({ directory: other, baseUrl: ignoring.baseUrl });
  assert.deepEqual(ignoring.requests, [spend.assetId, output.assetId]);
  assert.ok((await readFile(join(other, spend.assetId))).equals(real[spend.assetId]));
});

test('a cancelled proof aborts its download as ABORTED, keeping the partial file', async t => {
  const folder = await directory(t);
  const controller = new AbortController();
  const server = await serve(t);
  const assets = new ProvingAssets(provingOptions(downloadedProving({ directory: folder, baseUrl: server.baseUrl,
    fetch: abortingFetch(controller, 2 << 20) })));
  try {
    assert.equal(await code(assets.sapling(controller.signal)), 'ABORTED');
  } finally { await assets.close(); }
  assert.deepEqual(await readdir(folder), [`${spend.assetId}.part`]);
  assert.equal(await code(assets.sapling()), 'CLOSED');
});

test('downloaded proving options are checked when they are made', async () => {
  for (const options of [{ baseUrl: 'http://example.com/' }, { baseUrl: 'https://example.com/params' },
    { baseUrl: 'https://user:pass@example.com/' }, { directory: 'relative/path' }, { directory: 7 }, { fetch: 'fetch' }]) {
    assert.throws(() => downloadedProving(options), { code: 'INVALID_ARGUMENT' }, JSON.stringify(options));
  }
  for (const baseUrl of ['https://example.com/zcash-params/', 'http://localhost:8080/', 'http://127.0.0.1/', 'http://[::1]:1/']) {
    assert.equal(downloadedProving({ baseUrl }).kind, 'local');
  }
  assert.equal(await code(downloadProvingParameters({ directory: 'relative' })), 'INVALID_ARGUMENT');
  assert.ok(!existsSync('relative'));
});

test('a fetch wrapper counting the chunks it reads reports progress (docs/api/platforms.md)', async t => {
  const folder = await directory(t), server = await serve(t);
  const TOTAL = spend.byteLength + output.byteLength;
  const progress = [];
  let received = 0;
  // The wrapper the platforms guide shows: only ok, status, headers and body are read.
  const counting = async (input, init) => {
    const response = await fetch(input, init);
    const reader = response.body?.getReader();
    if (!reader) return response;
    const read = async () => {
      const chunk = await reader.read();
      if (!chunk.done) {
        received += chunk.value.byteLength;
        progress.push(Math.min(received / TOTAL, 1));
      }
      return chunk;
    };
    const body = { getReader: () => ({ read, cancel: reason => reader.cancel(reason) }) };
    return { ok: response.ok, status: response.status, headers: response.headers, body,
      arrayBuffer: () => response.arrayBuffer() };
  };
  await downloadProvingParameters({ directory: folder, baseUrl: server.baseUrl, fetch: counting });
  assert.equal(progress.at(-1), 1);
  assert.ok(progress.every((value, index) => index === 0 || value >= progress[index - 1]));
  assert.ok((await readFile(join(folder, spend.assetId))).equals(real[spend.assetId]));
});
