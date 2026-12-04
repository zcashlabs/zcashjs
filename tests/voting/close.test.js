// close() against a scripted engine: one close for every caller, and only once every call
// in flight has ended, whether or not it is an advance() (#195).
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
const gate = () => { let open; const opened = new Promise(resolve => { open = resolve; }); return { open, opened }; };
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

/** A voting instance whose engine calls and round fetches wait on `gates[name]` / `gates.round` when set. */
async function scripted(gates = {}) {
  const events = [];
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
    voting_round_trusted: () => ok({ title: 'round', proposals: [] }),
    voting_round_ensure: () => ok(),
    voting_ballot: () => ok(),
    voting_setup_bundles: () => ok({ bundle_count: 1 }),
    voting_close: () => ok(),
  };
  const engine = { start: async (_runtime, name) => {
    events.push(`${name} start`);
    await gates[name]?.opened;
    events.push(`${name} end`);
    return answers[name]();
  } };
  const fetch = async url => {
    if (url.includes('/round/')) await gates.round?.opened;
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
  };
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });
  return { voting, events };
}

test('a second close() resolves only once the database is closed (#195)', async () => {
  const closing = gate();
  const { voting, events } = await scripted({ voting_close: closing });
  const first = voting.close();
  const second = voting.close();
  let settled = false;
  second.then(() => { settled = true; });
  await tick();
  assert.equal(settled, false);
  closing.open();
  await Promise.all([first, second]);
  assert.equal(events.filter(e => e === 'voting_close start').length, 1);
});

test('close() waits for a setupBundles() call in flight (#195)', async () => {
  const setup = gate();
  const { voting, events } = await scripted({ voting_setup_bundles: setup });
  const running = voting.setupBundles(roundId, { accountId: 'a', treeState: Uint8Array.of(1) });
  await tick();
  const closed = voting.close().then(() => events.push('closed'));
  await tick();
  setup.open();
  await running;
  await closed;
  assert.deepEqual(events.filter(e => /setup|close/.test(e)),
    ['voting_setup_bundles start', 'voting_setup_bundles end', 'voting_close start', 'voting_close end', 'closed']);
});

test('a ballot() waiting on its round when close() runs rejects with CLOSED, never reaching the engine (#195)', async () => {
  const round = gate();
  const { voting, events } = await scripted({ round });
  const ballot = voting.ballot(roundId, [{ proposalId: 1, option: 0 }]);
  await tick();
  const closed = voting.close();
  round.open();
  await assert.rejects(ballot, { code: 'CLOSED' });
  await closed;
  assert.ok(!events.includes('voting_ballot start') && !events.includes('voting_round_ensure start'), events.join());
  assert.ok(events.includes('voting_close end'));
});

test('releaseSigner() releases only tokens signer() issued; close() releases the rest (#426)', async () => {
  const released = [];
  let next = 40;
  const engine = { start: async (_runtime, name, args) => {
    if (name === 'signer_create_account') return ok({ signerToken: ++next });
    if (name === 'signer_bind') return ok({});
    if (name === 'signer_release') { released.push(new DataView(args.buffer, args.byteOffset).getUint32(1, true)); return ok(); }
    return ({
      identity: () => ok({ voting: true }),
      voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
      voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
      voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
      voting_close: () => ok(),
    })[name]();
  } };
  const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });
  const first = await voting.signer('a', encoder.encode('mnemonic'));
  const second = await voting.signer('b', encoder.encode('mnemonic'));
  await voting.releaseSigner(first);
  assert.deepEqual(released, [first]);
  await assert.rejects(voting.releaseSigner(first), { code: 'INVALID_ARGUMENT' }, 'already released');
  await assert.rejects(voting.releaseSigner(7), { code: 'INVALID_ARGUMENT' }, 'not this instance\'s: the wallet\'s own signer');
  assert.deepEqual(released, [first]);
  await voting.close();
  assert.deepEqual(released, [first, second]);
  await assert.rejects(voting.releaseSigner(second), { code: 'CLOSED' });
});
