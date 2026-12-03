// createVoting's input checks against a scripted engine: bad input is refused with
// INVALID_ARGUMENT before any engine work, never passed on in another form.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoting } from '../../packages/voting/index.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
const encoder = new TextEncoder();
const ok = value => {
  if (value === undefined) return Uint8Array.of(0, 0);
  const bytes = encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};

function scripted(overrides = {}) {
  const calls = [];
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: [], vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
    voting_round_trusted: () => ok({ title: 'round', proposals: [] }),
    voting_round_ensure: () => ok(),
    voting_eligibility: () => ok({ eligible: true }),
    voting_setup_bundles: () => ok({}),
    voting_host_next: () => ok(),
    voting_advance: () => ok({ quiescence: { kind: 'idle' } }),
    voting_close: () => ok(),
    ...overrides,
  };
  return { calls, start: async (_runtime, name) => { calls.push(name); return answers[name](); } };
}
const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
const wallet = { [ENGINE]: { runtime: 1, generation: 1 } };
const options = engine => ({ engine, config: 'https://config.invalid/static.json', network: 'testnet', walletId: 'w', fetch });
const roundId = 'aa'.repeat(32);

test('byte inputs must be Uint8Arrays of the right length (#149)', async () => {
  const engine = scripted();
  const voting = await createVoting(wallet, options(engine));
  const invalid = field => ({ code: 'INVALID_ARGUMENT', message: new RegExp(field) });
  for (const hotkeySecret of ['ab'.repeat(64), Array(64).fill(1), new Uint8Array(32)]) {
    await assert.rejects(voting.advance(roundId, { hotkeySecret }), invalid('hotkeySecret'));
  }
  const delegation = { accountId: 'a', signerToken: 1 };
  for (const treeState of ['0a0b', { encoded: Uint8Array.of(1) }, undefined]) {
    await assert.rejects(voting.advance(roundId, { delegation: { ...delegation, treeState } }), invalid('delegation.treeState'));
    await assert.rejects(voting.eligibility(roundId, { accountId: 'a', treeState }), invalid('treeState'));
    await assert.rejects(voting.setupBundles(roundId, { accountId: 'a', treeState }), invalid('treeState'));
  }
  assert.ok(!engine.calls.includes('voting_advance') && !engine.calls.includes('voting_eligibility'));
  await voting.advance(roundId, { hotkeySecret: new Uint8Array(64), delegation: { ...delegation, treeState: Uint8Array.of(1) } });
});
