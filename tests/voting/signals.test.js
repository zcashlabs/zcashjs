// Cancellation and timeouts of the calls that fetch a round (#197), against a scripted
// engine and a vote server that never answers unless told to.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoting } from '../../packages/voting/index.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
// The rounds the scripted config authenticates: round ids are checked against them before any fetch (#426).
const AUTHENTICATED = ['aa', 'ab', 'bb'].map(b => ({ round_id: b.repeat(32), ea_pk: '' }));
// The wallet's network: the SDK's testnet preset, known by its genesis block (#211).
const TESTNET = { identity: 'zcash-testnet', genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38' };
// A static config source pinned by its checksum (#189); the scripted engine never checks it.
const CONFIG = `https://config.invalid/static.json?checksum=sha256:${'0'.repeat(64)}`;
const encoder = new TextEncoder();
const ok = value => {
  if (value === undefined) return Uint8Array.of(0, 0);
  const bytes = encoder.encode(JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const roundId = 'aa'.repeat(32);
const input = { accountId: 'a', treeState: Uint8Array.of(1) };
const settle = () => new Promise(resolve => setImmediate(resolve));

/**
 * A voting instance whose round fetches hang, ignoring their signal, until `answer()`;
 * `signals` holds each round fetch's signal and `calls` the engine calls.
 */
async function scripted() {
  const calls = [], signals = [], waiting = [];
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
    voting_round_trusted: () => ok({ title: 'round', proposals: [] }),
    voting_round_ensure: () => ok(),
    voting_ballot: () => ok(),
    voting_eligibility: () => ok({ eligible: true }),
    voting_setup_bundles: () => ok({}),
    voting_close: () => ok(),
  };
  const engine = { start: async (_runtime, name) => { calls.push(name); return answers[name](); } };
  const body = { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
  const fetch = async (url, init) => {
    if (!url.includes('/round/')) return body;
    signals.push(init.signal);
    return new Promise(resolve => waiting.push(() => resolve(body)));
  };
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });
  return { voting, calls, signals, answer: () => waiting.splice(0).forEach(resolve => resolve()) };
}

test('round() takes a signal that stops its fetch, even one fetch ignores (#197)', async () => {
  const { voting, signals } = await scripted();
  const controller = new AbortController();
  const round = voting.round(roundId, { signal: controller.signal });
  await settle();
  controller.abort();
  await assert.rejects(round, { code: 'ABORTED' });
  assert.equal(signals.length, 1);
  assert.ok(signals[0].aborted, 'the request was aborted');
  await assert.rejects(voting.round(roundId, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
  await assert.rejects(voting.round(roundId, { signal: 'soon' }), { code: 'INVALID_ARGUMENT', message: /signal/ });
});

test('an aborting caller leaves a shared round fetch to the callers still waiting (#197)', async () => {
  const { voting, signals, answer } = await scripted();
  const controller = new AbortController();
  const aborted = voting.round(roundId, { signal: controller.signal });
  const waiting = voting.round(roundId);
  await settle();
  controller.abort();
  await assert.rejects(aborted, { code: 'ABORTED' });
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
  answer();
  assert.equal((await waiting).title, 'round');
});

test('ballot, eligibility and setupBundles take a signal and stop before the engine (#197)', async () => {
  const { voting, calls } = await scripted();
  for (const call of [
    signal => voting.ballot(roundId, [{ proposalId: 1, option: 0 }], { signal }),
    signal => voting.eligibility(roundId, { ...input, signal }),
    signal => voting.setupBundles(roundId, { ...input, signal }),
  ]) {
    const controller = new AbortController();
    const running = call(controller.signal);
    await settle();
    controller.abort();
    await assert.rejects(running, { code: 'ABORTED' });
    await assert.rejects(call(AbortSignal.abort()), { code: 'ABORTED' });
  }
  assert.ok(!calls.some(name => ['voting_ballot', 'voting_eligibility', 'voting_setup_bundles'].includes(name)), calls.join());
});

test('a round fetch fails with TRANSPORT_ERROR after 30 s without a response (#197)', async t => {
  const { voting, signals } = await scripted();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const round = voting.round(roundId);
  await settle();
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(signals[0].aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(round, { code: 'TRANSPORT_ERROR', message: /no response within 30 seconds/ });
  assert.ok(signals[0].aborted);
});

test('close() ends the round fetches calls wait on; they reject with CLOSED (#197)', async () => {
  const { voting, signals } = await scripted();
  const ballot = voting.ballot(roundId, [{ proposalId: 1, option: 0 }]);
  await settle();
  await voting.close();
  await assert.rejects(ballot, { code: 'CLOSED' });
  assert.ok(signals[0].aborted);
});
