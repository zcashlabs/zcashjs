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
