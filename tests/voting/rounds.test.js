// Round responses against a scripted engine: shared while in flight, refreshed by round().
import assert from 'node:assert/strict';
import test from 'node:test';
import { driverCalls } from './driver.js';
import { createVoting } from '../../packages/voting/index.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
// The rounds the scripted config authenticates: round ids are checked against them before any fetch (#426).
const AUTHENTICATED = ['aa', 'ab', 'bb'].map(b => ({ round_id: b.repeat(32), ea_pk: '' }));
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
      voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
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

test('deriveHotkey() checks its inputs and returns the engine\'s bytes, clearing its copy (#347)', async () => {
  let given, result;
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
  assert.ok(result.subarray(6).every(b => b === 0), 'the engine result is cleared once copied');
  for (const [id, input, field] of [['AA'.repeat(32), { accountId: 'a', signerToken: 1 }, /roundId/],
    [roundId, { accountId: '', signerToken: 1 }, /accountId/], [roundId, { accountId: 'a', signerToken: -1 }, /signerToken/],
    [roundId, undefined, /signerToken|accountId/]]) {
    await assert.rejects(voting.deriveHotkey(id, input), { code: 'INVALID_ARGUMENT', message: field });
  }
  await voting.close();
});

test('deriveHotkey() keeps the wallet\'s codes, with fixed messages, from a failure frame or a rejecting transport (#347)', async () => {
  const frame = text => {
    const bytes = encoder.encode(text), out = new Uint8Array(6 + bytes.length);
    out[0] = 1; out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
    return out;
  };
  let reply;
  const { voting } = await scripted({ engineCalls: { voting_hotkey_derive: () => reply() } });
  const input = { accountId: 'acc', signerToken: 3 };
  const fixed = (code, engineText) => error => error.name === 'VotingError' && error.code === code
    && !error.message.includes('acc-detail') && engineText.test(error.cause?.message);
  reply = () => frame('SIGNER_REQUIRED: acc-detail');
  await assert.rejects(voting.deriveHotkey(roundId, input), fixed('SIGNER_REQUIRED', /acc-detail/));
  reply = () => frame('STALE_HANDLE');
  await assert.rejects(voting.deriveHotkey(roundId, input), fixed('STALE_HANDLE', /STALE_HANDLE/));
  // React Native's module rejects with the code as its message: started() makes it a VotingError too.
  reply = () => Promise.reject(new Error('SIGNER_REQUIRED'));
  await assert.rejects(voting.deriveHotkey(roundId, input), fixed('SIGNER_REQUIRED', /SIGNER_REQUIRED/));
  reply = () => Promise.reject(new Error('engine fault acc-detail'));
  await assert.rejects(voting.deriveHotkey(roundId, input), fixed('VOTING_FAILED', /acc-detail/));
  await voting.close();
});

// Every configured vote server is asked for the round; those that answer must agree on its proposals (#425).
const SERVERS = ['https://a.invalid', 'https://b.invalid', 'https://c.invalid'];
const PROPOSALS = [
  { id: 1, title: 'Fund it?', options: [{ index: 0, label: 'Yes' }, { index: 1, label: 'No' }] },
  { id: 2, title: 'Which?', options: [{ index: 0, label: 'A' }, { index: 1, label: 'B' }, { index: 2, label: 'C' }] },
];
const clone = value => JSON.parse(JSON.stringify(value));
// A voting instance whose servers answer with `proposals[server]` (a server mapped to null fails).
async function servers(proposals) {
  const fetched = [];
  const resolve = () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: SERVERS.map(url => ({ url })) });
  const { voting, calls } = await scripted({
    engineCalls: {
      voting_config_resolve: resolve,
      // The scripted engine returns the server's proposals as the bound round's: the response is the server's URL.
      voting_round_trusted: args => {
        const server = SERVERS.find(url => new TextDecoder().decode(args).includes(url));
        return ok({ title: 'round', status: 1, proposals: proposals[server] });
      },
    },
    body: url => {
      fetched.push(url);
      const server = SERVERS.find(base => url.startsWith(base));
      if (url.includes('/round/') && server && proposals[server] === null) return undefined;
      return encoder.encode(server ?? url).buffer;
    },
  });
  return { voting, calls, fetched };
}
const choices = [{ proposalId: 1, option: 0 }];

test('servers that agree on the proposals: the round binds, and a ballot is cast (#425)', async () => {
  const { voting, calls, fetched } = await servers(Object.fromEntries(SERVERS.map(url => [url, clone(PROPOSALS)])));
  assert.deepEqual((await voting.round(roundId)).proposals, PROPOSALS);
  assert.deepEqual(fetched.filter(url => url.includes('/round/')).map(url => new URL(url).origin), SERVERS, 'every server is asked');
  await voting.ballot(roundId, choices);
  assert.ok(calls.includes('voting_ballot'));
  assert.equal(calls.filter(name => name === 'voting_round_ensure').length, 1);
});

test('a server that does not answer is left out of the cross-check (#425)', async () => {
  const { voting, calls } = await servers({ [SERVERS[0]]: null, [SERVERS[1]]: clone(PROPOSALS), [SERVERS[2]]: clone(PROPOSALS) });
  assert.deepEqual((await voting.round(roundId)).proposals, PROPOSALS);
  await voting.ballot(roundId, choices);
  assert.ok(calls.includes('voting_ballot'));
});

for (const [what, change] of [
  ['an option label', p => { p[0].options[0].label = 'No'; p[0].options[1].label = 'Yes'; }],
  ['the option order', p => { p[0].options.reverse(); }],
  ['the option count', p => { p[1].options.pop(); }],
  ['the proposal order', p => { p.reverse(); }],
  ['a proposal title', p => { p[1].title = 'Which one?'; }],
  ['the proposal count', p => { p.push({ id: 3, title: 'More?', options: [{ index: 0, label: 'Yes' }] }); }],
  ['an option description', p => { p[0].options[0].description = 'Spend it all'; }],
]) {
  test(`servers that disagree on ${what}: SERVERS_DISAGREE, and no ballot (#425)`, async () => {
    const changed = clone(PROPOSALS);
    change(changed);
    // The dishonest server is the last one asked: the first answer alone would have looked fine.
    const { voting, calls } = await servers({ [SERVERS[0]]: clone(PROPOSALS), [SERVERS[1]]: null, [SERVERS[2]]: changed });
    const disagree = { code: 'SERVERS_DISAGREE', message: /proposals differently/ };
    await assert.rejects(voting.round(roundId), disagree);
    await assert.rejects(voting.ballot(roundId, choices), disagree);
    await assert.rejects(voting.advance(roundId), disagree);
    assert.ok(!calls.includes('voting_round_ensure') && !calls.includes('voting_ballot') && !calls.includes('voting_advance'), calls.join());
    const error = await voting.round(roundId).catch(e => e);
    assert.match(error.cause.message, /https:\/\/a\.invalid and https:\/\/c\.invalid/);
    assert.doesNotMatch(error.message, /invalid/, 'the message names no server');
  });
}

test('one vote server: nothing to cross-check (#425)', async () => {
  const { voting, calls } = await scripted({ round: () => ({ status: 1, proposals: PROPOSALS }) });
  assert.deepEqual((await voting.round(roundId)).proposals, PROPOSALS);
  await voting.ballot(roundId, choices);
  assert.ok(calls.includes('voting_ballot'));
});

test('a round the config does not authenticate is refused before any request (#426)', async () => {
  const { voting, fetched, calls } = await scripted();
  const unauthenticated = 'cc'.repeat(32);
  const before = fetched.length;
  await assert.rejects(voting.round(unauthenticated), { code: 'INVALID_ARGUMENT', message: /does not authenticate/ });
  await assert.rejects(voting.ballot(unauthenticated, [{ proposalId: 1, option: 0 }]), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(voting.advance(unauthenticated), { code: 'INVALID_ARGUMENT' });
  assert.equal(fetched.length, before, 'no vote server was asked');
  assert.ok(!calls.includes('voting_round_trusted'));
  await voting.round(roundId);
  assert.equal(fetched.filter(url => url.includes('/round/')).length, 1);
});
