// #88: wallet.privateStatus through the whole stack: worker, engine, the poll-driven PIR
// bridge and the app's fetch. The server is stubbed; the manifest names a block the
// wallet scanned (40,000 in the RC4 fixture) or one it did not.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createWalletClient, defineNetwork } from '@zcashlabs/zcash.js';
import { readFixture } from '../support/fixtures.js';

const SESSION_LEN = 44_544;
const fill = (n, byte) => Array.from({ length: n }, () => byte);
function server({ anchorHash, queries }) {
  const publicBytes = new Uint8Array(SESSION_LEN);
  const manifest = { protocol: 'status-pir-v3-native-two-mask-m29', network: fill(32, 3), salt: fill(32, 2), generation: 1,
    recovery_epoch: 0, coverage_start: 39_000, anchor_height: 40_000, anchor_hash: anchorHash, observed_ms: Date.now(),
    entries: 0, rows_digest: fill(32, 4), public_digest: [...crypto.createHash('sha256').update(publicBytes).digest()] };
  const seen = [];
  const fetch = async (url, init = {}) => {
    seen.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    if (url.endsWith('/status/v1/init')) return new Response(JSON.stringify(manifest));
    if (url.includes('/status/v1/session/')) return new Response(publicBytes);
    queries.push(init.body);
    return new Response(null, { status: 503 });
  };
  return { fetch, seen };
}

test('privateStatus runs Status PIR through the wallet engine and the app fetch (#88)', async t => {
  if (process.platform !== 'linux') return t.skip('persistent wallet storage requires Linux');
  const fixture = JSON.parse(readFixture('nu7/legacy-proposed.json'));
  const path = await mkdtemp(join(tmpdir(), 'private-status-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, 'wallet.db'), gunzipSync(readFixture('nu7/legacy-proposed.db.gz')), { mode: 0o600 });
  const network = await defineNetwork({ identity: 'private-status', genesisHash: fixture.genesis,
    parametersFormat: 'zcash-js-network/1', parameters: Buffer.from(fixture.parameters, 'hex') });
  const queries = [];
  const known = server({ anchorHash: fill(32, 8), queries });
  const open = pir => createWalletClient('http://127.0.0.1:1', { network,
    storage: { kind: 'node-filesystem', path }, recovery: { mode: 'offline' }, ...(pir ? { pir } : {}) });
  const txid = 'ab'.repeat(32);

  let wallet = await open();
  try {
    await assert.rejects(wallet.privateStatus({ txid }), { code: 'METHOD_NOT_SUPPORTED' });
  } finally { await wallet.close(); }

  wallet = await open({ status: { origin: 'https://pir.example' }, fetch: known.fetch });
  try {
    // The server failing the query is a transport error, after a real manifest, session and query.
    await assert.rejects(wallet.privateStatus({ txid }), { code: 'TRANSPORT_ERROR' });
    assert.deepEqual(known.seen.map(s => s.replace(/session\/[0-9a-f]+/, 'session/…')),
      ['GET /status/v1/init', 'GET /status/v1/session/…', 'POST /status/v1/query']);
    assert.ok(queries[0] instanceof Uint8Array && queries[0].length > 70_000, 'an encrypted query, not the txid');
    assert.equal(Buffer.from(queries[0]).indexOf(Buffer.from(txid, 'hex')), -1);
    await assert.rejects(wallet.privateStatus({ txid: 'not-a-txid' }), { code: 'INVALID_ARGUMENT' });
  } finally { await wallet.close(); }

  const unknown = server({ anchorHash: fill(32, 9), queries: [] });
  wallet = await open({ status: { origin: 'https://pir.example' }, fetch: unknown.fetch });
  try {
    // A manifest anchored to a block the wallet never scanned is refused before the session.
    await assert.rejects(wallet.privateStatus({ txid }), { code: 'PROTOCOL_MISMATCH' });
    assert.deepEqual(unknown.seen, ['GET /status/v1/init']);
  } finally { await wallet.close(); }
  await assert.rejects(open({ status: { origin: 'http://pir.example' } }), { code: 'INVALID_ARGUMENT' });
});

test('recoverReceivers runs a Receiver round through the engine and the app fetch (#88)', async t => {
  if (process.platform !== 'linux') return t.skip('persistent wallet storage requires Linux');
  const fixture = JSON.parse(readFixture('nu7/legacy-proposed.json'));
  const path = await mkdtemp(join(tmpdir(), 'private-receiver-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, 'wallet.db'), gunzipSync(readFixture('nu7/legacy-proposed.db.gz')), { mode: 0o600 });
  const network = await defineNetwork({ identity: 'private-receiver', genesisHash: fixture.genesis,
    parametersFormat: 'zcash-js-network/1', parameters: Buffer.from(fixture.parameters, 'hex') });
  const seen = [];
  const fetch = async (url, init = {}) => { seen.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`); return new Response(null, { status: 503 }); };
  const wallet = await createWalletClient('http://127.0.0.1:1', { network, storage: { kind: 'node-filesystem', path },
    recovery: { mode: 'offline' }, pir: { receiver: { origin: 'https://pir.example' }, fetch } });
  try {
    const accountId = fixture.plan.accountId;
    // Recovery is enabled, then the inventory head is requested from the receiver routes;
    // the server failing is a transport error and leaves the wallet open.
    await assert.rejects(wallet.recoverReceivers({ accountId }), { code: 'TRANSPORT_ERROR' });
    assert.equal(seen.length, 1);
    assert.match(seen[0], /^GET \/receiver\//);
    assert.ok(await wallet.accounts.get({ accountId }), 'the wallet stays usable');
    await assert.rejects(wallet.privateStatus({ txid: 'ab'.repeat(32) }), { code: 'METHOD_NOT_SUPPORTED' });
  } finally { await wallet.close(); }
});

test('private Enhance is refused on the browser WASM wallet, which lacks the clock it needs (#88)', async t => {
  if (process.platform !== 'linux') return t.skip('persistent wallet storage requires Linux');
  const fixture = JSON.parse(readFixture('nu7/legacy-proposed.json'));
  const path = await mkdtemp(join(tmpdir(), 'private-enhance-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, 'wallet.db'), gunzipSync(readFixture('nu7/legacy-proposed.db.gz')), { mode: 0o600 });
  const network = await defineNetwork({ identity: 'private-enhance', genesisHash: fixture.genesis,
    parametersFormat: 'zcash-js-network/1', parameters: Buffer.from(fixture.parameters, 'hex') });
  await assert.rejects(createWalletClient('http://127.0.0.1:1', { network, storage: { kind: 'node-filesystem', path },
    recovery: { mode: 'offline' }, pir: { enhance: { origin: 'https://pir.example' } } }), { code: 'RUNTIME_UNAVAILABLE' });
});
