// advance()'s progress callback and proof concurrency, and trackShares(), against a scripted engine (#295).
import assert from 'node:assert/strict';
import test from 'node:test';
import { driverCalls } from './driver.js';
import { createVoting } from '../../packages/voting/index.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
// The rounds the scripted config authenticates: round ids are checked against them before any fetch (#426).
const AUTHENTICATED = ['aa', 'ab', 'bb'].map(b => ({ round_id: b.repeat(32), ea_pk: '' }));
const TESTNET = { identity: 'zcash-testnet', genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38' };
const CONFIG = `https://config.invalid/static.json?checksum=sha256:${'0'.repeat(64)}`;
const roundId = 'aa'.repeat(32);
const encoder = new TextEncoder();
const ok = value => {
  if (value === undefined) return Uint8Array.of(0, 0);
  const bytes = encoder.encode(JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const contextOf = args => {
  // The context is the last argument, a string.
  const view = new DataView(args.buffer, args.byteOffset, args.byteLength);
  let at = 0, last;
  while (at < args.length) {
    const tag = args[at++];
    if (tag === 0) { last = null; continue; }
    const n = view.getUint32(at, true); at += 4;
    if (tag === 1) { last = n; continue; }
    last = tag === 2 ? new TextDecoder().decode(args.subarray(at, at + n)) : null; at += n;
  }
  return JSON.parse(last);
};

function scripted({ status = 1, overrides = {} } = {}) {
  const calls = [];
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
    voting_round_trusted: () => ok({ title: 'round', proposals: [], status }),
    voting_round_ensure: () => ok(),
    voting_host_next: () => ok(),
    voting_progress_next: () => ok(),
    voting_advance: () => ok({ quiescence: { kind: 'no_work_left' } }),
    voting_close: () => ok(),
    ...overrides,
  };
  // The driver runs on its own thread: its outcome is polled (#296).
  Object.assign(answers, driverCalls(answers.voting_advance, answers.voting_track_shares));
  return { calls, start: async (_runtime, name, args) => { calls.push({ name, args: args.slice() }); return answers[name](args); } };
}
const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
const open = engine => createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET },
  { engine, config: CONFIG, network: 'testnet', walletId: 'w', fetch });

test('onProgress receives the driver\'s events as it runs, then the run\'s end', async () => {
  const proof = { kind: 'step_progress', step: { kind: 'cast_vote' }, progress: { kind: 'vote_commit', vote_commit_stage: 'proof_starting' } };
  const batches = [
    { events: [{ kind: 'plan_refreshed' }, { kind: 'step_selected' }], dropped: 0, ended: false },
    { events: [proof], dropped: 3, ended: false },
    { events: [{ kind: 'step_finished' }], dropped: 0, ended: true },
  ];
  let release;
  const driver = new Promise(resolve => { release = resolve; });
  const engine = scripted({ overrides: {
    voting_progress_next: () => ok(batches.shift()),
    voting_advance: async () => { await driver; return ok({ quiescence: { kind: 'needs_ballot' } }); },
  } });
  const voting = await open(engine);
  const seen = [];
  const run = voting.advance(roundId, { onProgress: event => { seen.push(event.kind); if (seen.length === 1) throw Error('app bug'); } });
  while (seen.length < 4) await new Promise(resolve => setTimeout(resolve, 5));
  release();
  assert.equal((await run).quiescence.kind, 'needs_ballot');
  assert.deepEqual(seen, ['plan_refreshed', 'step_selected', 'events_dropped', 'step_progress', 'step_finished', 'quiescence']);
  const context = contextOf(engine.calls.find(c => c.name === 'voting_advance').args);
  assert.equal(context.progress, true);
  // Without a callback, the engine keeps no events and none are polled.
  const quiet = scripted();
  await (await open(quiet)).advance(roundId);
  assert.equal(contextOf(quiet.calls.find(c => c.name === 'voting_advance').args).progress, undefined);
  assert.ok(!quiet.calls.some(c => c.name === 'voting_progress_next'));
  await assert.rejects(voting.advance(roundId, { onProgress: 'x' }), { code: 'INVALID_ARGUMENT', message: /onProgress/ });
});

test('a closed round reports its end to onProgress without running the driver', async () => {
  const engine = scripted({ status: 3 });
  const seen = [];
  await (await open(engine)).advance(roundId, { onProgress: event => seen.push(event) });
  assert.deepEqual(seen, [{ kind: 'quiescence', quiescence: { kind: 'round_closed', status: 3 } }]);
});

test('maxProofConcurrency reaches the engine, from 1 to 15', async () => {
  const engine = scripted();
  const voting = await open(engine);
  await voting.advance(roundId, { maxProofConcurrency: 3 });
  assert.equal(contextOf(engine.calls.find(c => c.name === 'voting_advance').args).maxProofConcurrency, 3);
  for (const bad of [0, 16, 1.5, '2']) {
    await assert.rejects(voting.advance(roundId, { maxProofConcurrency: bad }), { code: 'INVALID_ARGUMENT', message: /maxProofConcurrency/ });
  }
});

test('trackShares() runs one share-tracking pass, serving its requests like advance()', async () => {
  const pass = { unconfirmed_at_entry: 2, confirmed: [], resubmitted: [], ambiguous: [], unrecoverable: [], cancelled: false,
    next_delay_seconds: 600 };
  const engine = scripted({ overrides: { voting_track_shares: () => ok(pass) } });
  const voting = await open(engine);
  assert.deepEqual(await voting.trackShares(roundId, { nowSeconds: 1000 }), pass);
  const call = engine.calls.find(c => c.name === 'voting_track_shares');
  assert.equal(contextOf(call.args).nowSeconds, 1000);
  assert.ok(engine.calls.some(c => c.name === 'voting_host_next'), 'its helper requests are served');
  assert.ok(!engine.calls.some(c => c.name === 'voting_advance'));
  await assert.rejects(voting.trackShares(roundId, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
  // A finalized round has nothing left to track.
  const done = scripted({ status: 3 });
  const report = await (await open(done)).trackShares(roundId);
  assert.equal(report.next_delay_seconds, null);
  assert.ok(!done.calls.some(c => c.name === 'voting_track_shares'));
});
