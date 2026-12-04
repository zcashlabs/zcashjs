// Round responses against a scripted engine: shared while in flight, refreshed by round().
import assert from 'node:assert/strict';
import test from 'node:test';
import { driverCalls } from './driver.js';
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

// A voting instance on a scripted engine whose round has `round()`'s fields and whose driver stops
// with `kind`; records engine calls and fetched URLs.
async function scripted({ round = () => ({ status: 1 }), kind = 'no_work_left', engineCalls = {}, runtimes, body = () => new ArrayBuffer(1) } = {}) {
  const calls = [], fetched = [], onRuntime = [];
  const driver = driverCalls(() => ok({ quiescence: { kind } }));
  const engine = { start: async (runtime, name, args) => {
    calls.push(name);
    onRuntime.push([name, runtime]);
    if (engineCalls[name]) return engineCalls[name](args);
    return ({
      identity: () => ok({ voting: true }),
      voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
      voting_config_resolve: () => ok({ authenticated_rounds: [], vote_servers: [{ url: 'https://vote.invalid' }] }),
      voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
      voting_round_trusted: () => ok({ title: 'round', proposals: [], ...round() }),
      voting_round_ensure: () => ok(),
      voting_ballot: () => ok(),
      voting_host_next: () => ok(),
      ...driver,
      voting_close: () => ok(),
    })[name](args);
  }, ...runtimes };
  const fetch = async url => {
    fetched.push(url);
    await new Promise(resolve => setTimeout(resolve, 5));
    const bytes = body(url);
    return bytes ? { ok: true, status: 200, arrayBuffer: async () => bytes } : { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });
  return { voting, calls, fetched, onRuntime };
}

test('round() refreshes the round; concurrent calls share one fetch (#147)', async () => {
  let status = 1;
  const { voting, calls, fetched } = await scripted({ round: () => ({ status }) });
  const roundFetches = () => fetched.filter(url => url.includes('/round/')).length;
  const ensures = () => calls.filter(name => name === 'voting_round_ensure').length;

  const [a, b] = await Promise.all([voting.round(roundId), voting.round(roundId)]);
  assert.equal(a, b);
  assert.equal(roundFetches(), 1);
  assert.equal(ensures(), 1);
  await Promise.all([voting.ballot(roundId, [{ proposalId: 1, option: 0 }]), voting.ballot(roundId, [{ proposalId: 1, option: 0 }])]);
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
    await assert.rejects(voting.ballot(bad, [{ proposalId: 1, option: 0 }]), invalid);
    await assert.rejects(voting.eligibility(bad, input), invalid);
    await assert.rejects(voting.setupBundles(bad, input), invalid);
    await assert.rejects(voting.advance(bad), invalid);
  }
  assert.equal(fetched.length, before, 'no request went out');
  await voting.round(roundId);
  assert.equal(fetched.at(-1), `https://vote.invalid/shielded-vote/v1/round/${roundId}`);
});

test('a closed round takes no ballot and advance() reports it closed; an empty ballot is refused (#212)', async () => {
  const choices = [{ proposalId: 1, option: 0 }];
  const open = await scripted({ kind: 'needs_ballot' });
  await assert.rejects(open.voting.ballot(roundId, []), { code: 'INVALID_ARGUMENT', message: /choices/ });
  await open.voting.ballot(roundId, choices);
  assert.equal((await open.voting.advance(roundId)).quiescence.kind, 'needs_ballot');

  for (const status of [3, 5]) {
    const { voting, calls } = await scripted({ round: () => ({ status }), kind: 'needs_ballot' });
    await assert.rejects(voting.ballot(roundId, choices), { code: 'INVALID_ARGUMENT', message: /no more ballots/ });
    assert.deepEqual((await voting.advance(roundId)).quiescence, { kind: 'round_closed', status });
    assert.ok(!calls.includes('voting_ballot') && !calls.includes('voting_advance'), calls.join());
  }
  // Tallying, or past voteEndTime: the driver still runs (shares), but the app is not asked to act.
  for (const round of [{ status: 2 }, { status: 1, voteEndTime: 1000 }]) {
    const { voting, calls } = await scripted({ round: () => round, kind: 'needs_bundle_setup' });
    await assert.rejects(voting.ballot(roundId, choices), { code: 'INVALID_ARGUMENT', message: /no more ballots/ });
    const { quiescence } = await voting.advance(roundId);
    assert.deepEqual(quiescence, { kind: 'round_closed', status: round.status, unmet: { kind: 'needs_bundle_setup' } });
    assert.ok(calls.includes('voting_advance'));
  }
  const ending = await scripted({ round: () => ({ status: 1, voteEndTime: 2000 }), kind: 'needs_ballot' });
  assert.equal((await ending.voting.advance(roundId, { nowSeconds: 1999 })).quiescence.kind, 'needs_ballot');
  assert.equal((await ending.voting.advance(roundId, { nowSeconds: 2000 })).quiescence.kind, 'round_closed');
});

test('openRounds() lists the open rounds from one request, writing nothing (#298)', async () => {
  const open = [{ roundId, round: { status: 1, title: 'open' } }];
  let given;
  const { voting, calls, fetched } = await scripted({ engineCalls: {
    voting_open_rounds: args => { given = args; return ok(open); },
  } });
  const before = fetched.length;
  const rounds = await voting.openRounds({ nowSeconds: 1234 });
  assert.deepEqual(rounds, open);
  assert.ok(Object.isFrozen(rounds[0]));
  // This server answers the overview with something other than a JSON object: the full list (#348).
  assert.deepEqual(fetched.slice(before), ['https://vote.invalid/shielded-vote/v1/rounds/overview',
    'https://vote.invalid/shielded-vote/v1/rounds']);
  assert.ok(!calls.includes('voting_round_ensure') && !calls.includes('voting_round_trusted'), calls.join());
  // nowSeconds is the last argument, a u32.
  assert.deepEqual([...given.subarray(-5)], [1, 0xd2, 0x04, 0, 0]);
  await assert.rejects(voting.openRounds({ nowSeconds: -1 }), { code: 'INVALID_ARGUMENT', message: /nowSeconds/ });
  await assert.rejects(voting.openRounds({ signal: AbortSignal.abort() }), { code: 'ABORTED' });
  await voting.close();
  await assert.rejects(voting.openRounds(), { code: 'CLOSED' });
});

test('the config is verified on a runtime of its own, released on close; refresh() fetches it again (#298)', async () => {
  const created = [], destroyed = [];
  const { voting, onRuntime, fetched } = await scripted({ runtimes: {
    createRuntime: () => { created.push(9); return 9; },
    destroyRuntime: runtime => destroyed.push(runtime),
  } });
  const on = name => onRuntime.filter(([n]) => n === name).map(([, runtime]) => runtime);
  await voting.round(roundId);
  assert.deepEqual(on('voting_config_resolve'), [9]);
  assert.deepEqual(on('voting_round_trusted'), [9]);
  assert.deepEqual(on('voting_round_ensure'), [1], 'registering the round stays on the wallet\'s owner');
  const configs = () => fetched.filter(url => url.endsWith('/dynamic.json')).length;
  assert.equal(configs(), 1);
  await voting.refresh();
  assert.equal(configs(), 2);
  assert.deepEqual(on('voting_config_resolve'), [9, 9]);
  assert.deepEqual(destroyed, []);
  await voting.close();
  assert.deepEqual(destroyed, [9]);
});

test('openRounds() asks for the overview, reuses the list for a minute, and refetches it when asked (#348)', async () => {
  const lists = [];
  const overview = encoder.encode(' {"completed_round_count":1679}').buffer;
  const { voting, fetched } = await scripted({
    engineCalls: { voting_open_rounds: args => { lists.push(new TextDecoder().decode(args.subarray(-5 - 31, -5))); return ok([]); } },
    body: url => url.endsWith('/rounds/overview') ? overview : new ArrayBuffer(1),
  });
  const listFetches = () => fetched.filter(url => url.includes('/shielded-vote/v1/rounds'));
  await Promise.all([voting.openRounds(), voting.openRounds()]);
  await voting.openRounds({ nowSeconds: 99 });
  assert.deepEqual(listFetches(), ['https://vote.invalid/shielded-vote/v1/rounds/overview'],
    'one overview request, shared and then reused; the full list is never fetched');
  assert.equal(lists.length, 3, 'each call filters the list at its own time');
  assert.ok(lists.every(list => list.endsWith('{"completed_round_count":1679}')));
  await voting.openRounds({ fresh: true });
  assert.equal(listFetches().length, 2, 'fresh: true fetches again');
  await voting.refresh();
  await voting.openRounds();
  assert.equal(listFetches().length, 3, 'refresh() drops the list');
  await assert.rejects(voting.openRounds({ fresh: 1 }), { code: 'INVALID_ARGUMENT', message: /fresh/ });
  // One caller's abort ends its own wait, not the shared fetch.
  const aborted = new AbortController();
  const waiting = voting.openRounds({ fresh: true, signal: aborted.signal });
  const other = voting.openRounds();
  aborted.abort();
  await assert.rejects(waiting, { code: 'ABORTED' });
  assert.deepEqual(await other, []);
  await voting.close();
});

test('openRounds() reuses the list for 60 seconds (#348)', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { voting, fetched } = await scripted({
    engineCalls: { voting_open_rounds: () => ok([]) },
    body: url => url.endsWith('/rounds/overview') ? encoder.encode('{}').buffer : new ArrayBuffer(1),
  });
  const overviews = () => fetched.filter(url => url.endsWith('/rounds/overview')).length;
  await voting.openRounds({ nowSeconds: 1 });
  t.mock.timers.tick(59_999);
  await voting.openRounds({ nowSeconds: 1 });
  assert.equal(overviews(), 1);
  t.mock.timers.tick(1);
  await voting.openRounds({ nowSeconds: 1 });
  assert.equal(overviews(), 2);
  await voting.close();
});

test('deriveHotkey() checks its inputs and returns the engine\'s bytes, clearing its copy (#347)', async () => {
  let result, given;
  const { voting } = await scripted({ engineCalls: {
    voting_hotkey_derive: args => {
      given = args.slice(); // owned() clears its arguments after the call
      result = new Uint8Array(2 + 4 + 107);
      result[1] = 3; new DataView(result.buffer).setUint32(2, 107, true);
      result.fill(5, 6, 70); result.fill(6, 70);
      return result;
    },
  } });
  const hotkey = await voting.deriveHotkey(roundId, { accountId: 'acc', signerToken: 3 });
  assert.ok(Object.isFrozen(hotkey));
  assert.deepEqual([hotkey.secret.length, hotkey.address.length], [64, 43]);
  assert.ok(hotkey.secret.every(b => b === 5) && hotkey.address.every(b => b === 6));
  assert.ok(new TextDecoder().decode(given).includes(roundId));
  for (const [id, input, field] of [['AA'.repeat(32), { accountId: 'a', signerToken: 1 }, /roundId/],
    [roundId, { accountId: '', signerToken: 1 }, /accountId/], [roundId, { accountId: 'a', signerToken: -1 }, /signerToken/],
    [roundId, undefined, /signerToken|accountId/]]) {
    await assert.rejects(voting.deriveHotkey(id, input), { code: 'INVALID_ARGUMENT', message: field });
  }
  await voting.close();
});
