// advance() against a scripted engine: a driver failure while the loop is between
// requests rejects advance() instead of escaping as an unhandled rejection (#101).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoting } from '../../packages/voting/index.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
const encoder = new TextEncoder();
const frame = (status, text) => {
  if (text === undefined) return Uint8Array.of(status, 0);
  const bytes = encoder.encode(text), out = new Uint8Array(6 + bytes.length);
  out[0] = status; out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const ok = value => frame(0, value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value));

function scriptedEngine({ advance }) {
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: [], vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => { const out = Uint8Array.of(0, 1, 1, 0, 0, 0); return out; },
    voting_round_trusted: () => ok({ title: 'round', proposals: [] }),
    voting_round_ensure: () => ok(),
    voting_host_next: () => ok(),
    voting_advance: advance,
  };
  return { start: async (_runtime, name) => answers[name]() };
}

test('a driver failure between host requests rejects advance (#101)', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const engine = scriptedEngine({ advance: () => new Promise((_, reject) =>
      setTimeout(() => reject(Object.assign(new Error('INVALID_ARGUMENT'), { code: 'INVALID_ARGUMENT' })), 25)) });
    const wallet = { [ENGINE]: { runtime: 1, generation: 1 } };
    const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
    const voting = await createVoting(wallet, { engine, config: 'https://config.invalid/static.json', network: 'testnet',
      walletId: 'w', fetch });
    await assert.rejects(voting.advance('aa'.repeat(32)), /INVALID_ARGUMENT/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// Decodes the engine's argument frames (see packages/voting/index.js encodeArgs).
function decodeArgs(bytes) {
  const out = [], view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), text = new TextDecoder();
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at++];
    if (tag === 0) { out.push(undefined); continue; }
    const n = view.getUint32(at, true); at += 4;
    if (tag === 1) out.push(n);
    else { const chunk = bytes.subarray(at, at + n); at += n; out.push(tag === 2 ? text.decode(chunk) : chunk); }
  }
  return out;
}

test('each advance() polls only its own request channel (#109)', async () => {
  const polled = [], contexts = [];
  const engine = scriptedEngine({ advance: () => new Promise(resolve => setTimeout(() => resolve(ok({ quiescence: { kind: 'idle' } })), 60)) });
  const start = engine.start;
  engine.start = async (runtime, name, args) => {
    if (name === 'voting_host_next') polled.push(decodeArgs(args)[0]);
    if (name === 'voting_advance') contexts.push(JSON.parse(decodeArgs(args).at(-1)).channel);
    return start(runtime, name, args);
  };
  const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
  const open = walletId => createVoting({ [ENGINE]: { runtime: 1, generation: 1 } }, { engine,
    config: 'https://config.invalid/static.json', network: 'testnet', walletId, fetch });
  const [a, b] = [await open('a'), await open('b')];
  await Promise.all([a.advance('aa'.repeat(32)), b.advance('bb'.repeat(32))]);
  assert.equal(contexts.length, 2);
  assert.notEqual(contexts[0], contexts[1]);
  for (const channel of contexts) assert.match(channel, /^[0-9a-z]{8,}-\d+$/, 'a per-instance prefix and a count');
  assert.ok(polled.length > 0);
  assert.ok(polled.every(channel => contexts.includes(channel)), 'polls used only the runs\' own channels');
  assert.ok(contexts.every(channel => polled.includes(channel)), 'each run polled its own channel');
});

test('advance() names the delegation after the round title by default (#148)', async () => {
  const contexts = [];
  const engine = scriptedEngine({ advance: () => ok({ quiescence: { kind: 'idle' } }) });
  const start = engine.start;
  engine.start = async (runtime, name, args) => {
    if (name === 'voting_advance') contexts.push(JSON.parse(decodeArgs(args).at(-1)));
    return start(runtime, name, args);
  };
  const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 } }, { engine,
    config: 'https://config.invalid/static.json', network: 'testnet', walletId: 'w', fetch });
  const delegation = { accountId: 'a', signerToken: 1, treeState: Uint8Array.of(1) };
  await voting.advance('aa'.repeat(32), { delegation });
  await voting.advance('aa'.repeat(32), { delegation: { ...delegation, roundName: 'custom' } });
  assert.deepEqual(contexts.map(c => c.delegation.roundName), ['round', 'custom']);
});
