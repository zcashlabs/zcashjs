// The host side of advance(): how each engine request is performed with fetch.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoting } from '../../packages/voting/index.js';
import { driverCalls } from './driver.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
// The wallet's network: the SDK's testnet preset, known by its genesis block (#211).
const TESTNET = { identity: 'zcash-testnet', genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38' };
// A static config source pinned by its checksum (#189); the scripted engines never check it.
const CONFIG = `https://config.invalid/static.json?checksum=sha256:${'0'.repeat(64)}`;
const encoder = new TextEncoder();
const ok = value => {
  if (value === undefined) return Uint8Array.of(0, 0);
  const bytes = encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
// The string arguments of an engine call (see packages/voting/index.js encodeArgs).
function strings(bytes) {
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

/** Runs advance() with one engine request answered by `answer`; returns the host's reply. */
async function serve(answer, request = {}) {
  let pending = { id: 1, method: 'GET', url: 'https://helper.invalid/x', headers: [], body: '',
    timeoutMs: 600_000, maxResponseBytes: 1024, ...request };
  let replied;
  const settled = new Promise(resolve => { replied = resolve; });
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: [], vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
    voting_round_trusted: () => ok({ title: 'round' }),
    voting_round_ensure: () => ok(),
    voting_host_next: () => { const next = pending; pending = undefined; return ok(next); },
    voting_host_reply: args => { replied(JSON.parse(strings(args)[2])); return Uint8Array.of(0, 4, 1); },
    ...driverCalls(async () => { await settled; return ok({ quiescence: { kind: 'idle' } }); }),
  };
  const engine = { start: async (_runtime, name, args) => answers[name](args) };
  const fetch = async (url, init) => url.startsWith('https://helper.invalid')
    ? answer(init) : { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });
  await voting.advance('aa'.repeat(32));
  return settled;
}

test('a response body is read no further than the limit (#152)', async () => {
  let pulled = 0, cancelled = false, aborted;
  const reply = await serve(init => {
    aborted = init.signal;
    return new Response(new ReadableStream({
      pull(controller) { pulled++; controller.enqueue(new Uint8Array(512)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }));
  });
  assert.equal(reply.failure, 'read');
  assert.ok(pulled <= 4, `read ${pulled} chunks`);
  assert.ok(cancelled && aborted.aborted);
  const declared = await serve(() => new Response('x', { headers: { 'content-length': '4096' } }));
  assert.equal(declared.failure, 'read');
  const small = await serve(() => new Response('hi'));
  assert.deepEqual([small.status, small.body], [200, '6869']);
});

test('redirects the platform hides or follows are reported, not passed off as responses (#152)', async () => {
  const opaque = await serve(() => ({ type: 'opaqueredirect', status: 0, headers: new Headers() }));
  assert.equal(opaque.failure, 'read');
  // React Native: followed whatever `redirect` said, and no `redirected` property.
  const followed = await serve(() => ({ status: 200, url: 'https://elsewhere.invalid/', headers: new Headers(),
    arrayBuffer: async () => new ArrayBuffer(0) }));
  assert.equal(followed.failure, 'read');
  const manual = await serve(() => new Response(null, { status: 302, headers: { location: '/y' } }));
  assert.equal(manual.status, 302);
});
