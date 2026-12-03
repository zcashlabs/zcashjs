// Round responses against a scripted engine: shared while in flight, refreshed by round().
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoting } from '../../packages/voting/index.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
// The wallet's network: the SDK's testnet preset, known by its genesis block (#211).
const TESTNET = { identity: 'zcash-testnet', genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38' };
// A static config source pinned by its checksum (#189); the scripted engines never check it.
const CONFIG = `https://config.invalid/static.json?checksum=sha256:${'0'.repeat(64)}`;
const encoder = new TextEncoder();
const ok = value => {
  if (value === undefined) return Uint8Array.of(0, 0);
  const bytes = encoder.encode(JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const roundId = 'aa'.repeat(32);

// A voting instance on a scripted engine whose round status is `status()`; records engine calls and fetched URLs.
async function scripted(status = () => 1) {
  const calls = [], fetched = [];
  const engine = { start: async (_runtime, name) => {
    calls.push(name);
    return ({
      identity: () => ok({ voting: true }),
      voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
      voting_config_resolve: () => ok({ authenticated_rounds: [], vote_servers: [{ url: 'https://vote.invalid' }] }),
      voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
      voting_round_trusted: () => ok({ title: 'round', proposals: [], status: status() }),
      voting_round_ensure: () => ok(),
      voting_ballot: () => ok(),
      voting_host_next: () => ok(),
      voting_advance: () => ok({ quiescence: { kind: 'no_work_left' } }),
    })[name]();
  } };
  const fetch = async url => {
    fetched.push(url);
    await new Promise(resolve => setTimeout(resolve, 5));
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
  };
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });
  return { voting, calls, fetched };
}

test('round() refreshes the round; concurrent calls share one fetch (#147)', async () => {
  let status = 1;
  const { voting, calls, fetched } = await scripted(() => status);
  const roundFetches = () => fetched.filter(url => url.includes('/round/')).length;
  const ensures = () => calls.filter(name => name === 'voting_round_ensure').length;

  const [a, b] = await Promise.all([voting.round(roundId), voting.round(roundId)]);
  assert.equal(a, b);
  assert.equal(roundFetches(), 1);
  assert.equal(ensures(), 1);
  await Promise.all([voting.ballot(roundId, []), voting.ballot(roundId, [])]);
  await voting.advance(roundId);
  assert.equal(roundFetches(), 1, 'ballots and advance() reuse the round');
  status = 2;
  assert.equal((await voting.round(roundId)).status, 2, 'round() sees the new phase');
  assert.equal(roundFetches(), 2);
});

test('a round id is 64 lowercase hex characters before it reaches the vote server (#196)', async () => {
  const { voting, fetched } = await scripted();
  const before = fetched.length;
  const input = { accountId: 'a', treeState: Uint8Array.of(1) };
  for (const bad of ['../../admin?x=1', 'AA'.repeat(32), 'aa'.repeat(31), `${'aa'.repeat(32)}/x`, 7, undefined]) {
    const invalid = { code: 'INVALID_ARGUMENT', message: /roundId/ };
    await assert.rejects(voting.round(bad), invalid, String(bad));
    await assert.rejects(voting.ballot(bad, []), invalid);
    await assert.rejects(voting.eligibility(bad, input), invalid);
    await assert.rejects(voting.setupBundles(bad, input), invalid);
    await assert.rejects(voting.advance(bad), invalid);
  }
  assert.equal(fetched.length, before, 'no request went out');
  await voting.round(roundId);
  assert.equal(fetched.at(-1), `https://vote.invalid/shielded-vote/v1/round/${roundId}`);
});
