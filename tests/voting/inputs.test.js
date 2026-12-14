// createVoting's input checks against a scripted engine: bad input is refused with
// INVALID_ARGUMENT before any engine work, never passed on in another form.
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
  const bytes = encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};

function scripted(overrides = {}) {
  const calls = [];
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
    voting_round_trusted: () => ok({ title: 'round', proposals: [] }),
    voting_round_ensure: () => ok(),
    voting_eligibility: () => ok({ eligible: true }),
    voting_setup_bundles: () => ok({}),
    voting_host_next: () => ok(),
    ...driverCalls(() => ok({ quiescence: { kind: 'idle' } })),
    voting_close: () => ok(),
    ...overrides,
  };
  return { calls, start: async (_runtime, name, args) => { calls.push(name); return answers[name](args); } };
}
const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
const wallet = { [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET };
const options = engine => ({ engine, config: CONFIG, network: 'testnet', walletId: 'w', fetch });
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

test('createVoting names the bad option before any engine call (#150)', async () => {
  const engine = scripted();
  const invalid = field => ({ code: 'INVALID_ARGUMENT', message: new RegExp(field) });
  await assert.rejects(createVoting(wallet, { ...options(engine), config: '/static.json' }), invalid('options.config'));
  await assert.rejects(createVoting(wallet, { ...options(engine), network: 'main' }), invalid('options.network'));
  await assert.rejects(createVoting(wallet, { ...options(engine), walletId: '' }), invalid('options.walletId'));
  await assert.rejects(createVoting(wallet, { ...options(engine), path: 1 }), invalid('options.path'));
  assert.deepEqual(engine.calls, []);
  await assert.rejects(createVoting({}, options(engine)), { code: 'RUNTIME_UNAVAILABLE', message: /runtime\.engine/ });
  await assert.rejects(createVoting(wallet, { ...options(engine), engine: undefined }),
    { code: 'RUNTIME_UNAVAILABLE', message: /options\.engine/ });
});

test('options.config must be pinned by its checksum unless allowUnpinnedConfig (#189)', async () => {
  const engine = scripted();
  const unpinned = 'https://config.invalid/static.json';
  for (const config of [unpinned, `${unpinned}?checksum=sha256:${'A'.repeat(64)}`, `${unpinned}?checksum=sha256:${'0'.repeat(63)}`,
    `${unpinned}?checksum=${'0'.repeat(64)}`, `${unpinned}#?checksum=sha256:${'0'.repeat(64)}`]) {
    await assert.rejects(createVoting(wallet, { ...options(engine), config }), { code: 'INVALID_ARGUMENT', message: /options\.config/ }, config);
  }
  await assert.rejects(createVoting(wallet, { ...options(engine), config: unpinned, allowUnpinnedConfig: 'yes' }),
    { code: 'INVALID_ARGUMENT', message: /allowUnpinnedConfig/ });
  assert.deepEqual(engine.calls, []);
  await createVoting(wallet, { ...options(engine), config: unpinned, allowUnpinnedConfig: true });
  await createVoting(wallet, { ...options(engine), config: `${unpinned}?v=2&checksum=sha256:${'ab'.repeat(32)}` });
});

test('createVoting failures carry codes (#150)', async () => {
  const failing = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(createVoting(wallet, { ...options(scripted()), fetch: failing }),
    error => error.code === 'TRANSPORT_ERROR' && !/static\.json/.test(error.message) && /fetch failed/.test(error.cause.message));
  await assert.rejects(createVoting(wallet, options(scripted({ voting_config_static: () => ok({}) }))),
    { code: 'PROTOCOL_MISMATCH', message: /dynamic config URLs/ });
  await assert.rejects(createVoting(wallet, options(scripted({ voting_config_static: () => ok({ dynamic_config_urls: [] }) }))),
    { code: 'PROTOCOL_MISMATCH', message: /dynamic config URLs/ });
  await assert.rejects(createVoting(wallet, options(scripted({
    voting_config_resolve: () => ok({ authenticated_rounds: [], vote_servers: [] }) }))), { code: 'PROTOCOL_MISMATCH', message: /vote servers/ });
  const refused = () => { const out = ok('INVALID_ARGUMENT'); out[0] = 1; return out; };
  await assert.rejects(createVoting(wallet, { ...options(scripted({ voting_open: refused })), path: '/tmp/v.db' }),
    { code: 'INVALID_ARGUMENT', message: /options\.path/ });
  await assert.rejects(createVoting(wallet, options(scripted({ identity: () => ok({ voting: false }) }))),
    { code: 'RUNTIME_UNAVAILABLE', message: /zcash\.js-native-voting.*zcash\.js-voting\/engine/ });
  for (const bad of [Uint8Array.of(0, 2, 9, 0, 0, 0, 1), Uint8Array.of(0, 1, 1), Uint8Array.of(0, 2, 1, 0, 0, 0, 0x7b, 0x7d)]) {
    await assert.rejects(createVoting(wallet, options(scripted({ identity: () => bad }))), { code: 'PROTOCOL_MISMATCH' });
  }
});

test('eligibility input is checked (#150)', async () => {
  const voting = await createVoting(wallet, options(scripted()));
  await assert.rejects(voting.eligibility(roundId), { code: 'INVALID_ARGUMENT', message: /input/ });
  await assert.rejects(voting.eligibility(roundId, { treeState: Uint8Array.of(1) }), { code: 'INVALID_ARGUMENT', message: /accountId/ });
  await assert.rejects(voting.eligibility(roundId, { accountId: 'a', treeState: Uint8Array.of(1), generation: -1 }),
    { code: 'INVALID_ARGUMENT', message: /u32/ });
});

test('inputs that used to reach the engine unchecked, or fail with a TypeError, are refused with INVALID_ARGUMENT (#198)', async () => {
  const invalid = field => ({ code: 'INVALID_ARGUMENT', message: new RegExp(field) });
  const engine = scripted();
  globalThis.__zakuraNative = engine;
  try {
    await assert.rejects(createVoting(wallet), invalid('options'));
  } finally { delete globalThis.__zakuraNative; }
  const voting = await createVoting(wallet, options(engine));
  await assert.rejects(voting.advance(roundId, null), invalid('input'));
  await assert.rejects(voting.advance(roundId, { nowSeconds: 'soon' }), invalid('nowSeconds'));
  const delegation = { accountId: 'a', signerToken: 1, treeState: Uint8Array.of(1) };
  await assert.rejects(voting.advance(roundId, { delegation: { ...delegation, accountId: undefined } }), invalid('delegation\\.accountId'));
  await assert.rejects(voting.advance(roundId, { delegation: { ...delegation, signerToken: '1' } }), invalid('delegation\\.signerToken'));
  await assert.rejects(voting.advance(roundId, { delegation: { ...delegation, roundName: 7 } }), invalid('delegation\\.roundName'));
  for (const choices of [undefined, {}, [null], [{ proposalId: '1', option: 0 }], [{ proposalId: 1 }], [{ proposalId: 1, option: -1 }]]) {
    await assert.rejects(voting.ballot(roundId, choices), invalid('choices'), JSON.stringify(choices));
  }
  await assert.rejects(voting.round(roundId, null), invalid('options'));
  await assert.rejects(voting.signer(undefined, 'words'), invalid('accountId'));
  await assert.rejects(voting.signer('a', undefined), invalid('mnemonic'));
  await assert.rejects(voting.signer('a', 'words', 1), invalid('passphrase'));
  assert.ok(!engine.calls.some(name => ['voting_advance', 'voting_ballot', 'signer_create_account'].includes(name)), engine.calls.join());
});

test('malformed engine JSON, a refused path and a closed instance say what happened (#198)', async () => {
  await assert.rejects(createVoting(wallet, options(scripted({ identity: () => ok('not json') }))),
    { code: 'PROTOCOL_MISMATCH', message: /engine result/ });
  const refused = () => { const out = ok('INVALID_ARGUMENT: the path leaves the engine root'); out[0] = 1; return out; };
  await assert.rejects(createVoting(wallet, { ...options(scripted({ voting_open: refused })), path: '/tmp/v.db' }), error => {
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.match(error.message, /options\.path/);
    // The engine's reason is in the engine error's cause, not the message (#332).
    assert.doesNotMatch(error.message, /engine root/);
    assert.equal(error.cause?.code, 'INVALID_ARGUMENT');
    assert.equal(error.cause?.cause?.message, 'INVALID_ARGUMENT: the path leaves the engine root');
    return true;
  });
  const voting = await createVoting(wallet, options(scripted()));
  await voting.close();
  assert.throws(() => voting.rounds(), { code: 'CLOSED', message: /closed.*createVoting/ });
});

test('createVoting refuses options.network for a wallet on another network (#211)', async () => {
  const engine = scripted();
  const mainnet = { [ENGINE]: wallet[ENGINE], network: { identity: 'zcash-mainnet',
    genesisHash: '00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08' } };
  const custom = { [ENGINE]: wallet[ENGINE], network: { identity: 'local-regtest', genesisHash: 'ab'.repeat(32) } };
  const mismatch = { code: 'NETWORK_MISMATCH', message: /options\.network/ };
  await assert.rejects(createVoting(wallet, { ...options(engine), network: 'mainnet' }), mismatch);
  await assert.rejects(createVoting(wallet, { ...options(engine), network: 'regtest' }), mismatch);
  await assert.rejects(createVoting(mainnet, { ...options(engine), network: 'testnet' }), mismatch);
  await assert.rejects(createVoting(custom, { ...options(engine), network: 'mainnet' }), mismatch);
  await assert.rejects(createVoting(custom, { ...options(engine), network: 'testnet' }), mismatch);
  await assert.rejects(createVoting({ [ENGINE]: wallet[ENGINE] }, options(engine)), { code: 'INVALID_ARGUMENT', message: /wallet/ });
  assert.deepEqual(engine.calls, []);
  await createVoting(mainnet, { ...options(engine), network: 'mainnet' });
  await createVoting(custom, { ...options(engine), network: 'regtest' });
});

test('eligibility() reports an account without notes as not eligible; signer() takes a string or UTF-8 bytes (#213)', async () => {
  const failed = message => () => { const out = ok(message); out[0] = 1; return out; };
  // The engine's NOT_ELIGIBLE code, not its message text (#300).
  const none = await createVoting(wallet, options(scripted({ voting_eligibility: failed('NOT_ELIGIBLE: no spendable voting notes at snapshot height 7') })));
  assert.deepEqual(await none.eligibility(roundId, { accountId: 'a', treeState: Uint8Array.of(1) }), { distinctNotes: 0,
    eligibleWeightZatoshi: 0, eligible: false, skippedSuffixBundles: 0, skippedSuffixNotes: 0, skippedSuffixValueZatoshi: 0 });
  const other = await createVoting(wallet, options(scripted({ voting_eligibility: failed('wallet is not synced to voting snapshot height 7') })));
  await assert.rejects(other.eligibility(roundId, { accountId: 'a', treeState: Uint8Array.of(1) }), error => error.code === 'VOTING_FAILED' && /not synced/.test(error.cause.message));

  const engine = scripted({ signer_create_account: () => ok({ signerToken: 5 }), signer_bind: () => ok() });
  const voting = await createVoting(wallet, options(engine));
  assert.equal(await voting.signer('a', 'abandon art'), 5);
  assert.equal(await voting.signer('a', new TextEncoder().encode('abandon art'), new TextEncoder().encode('pass')), 5);
  for (const [mnemonic, type] of [[7, 'number'], [[1], 'an array'], [new ArrayBuffer(1), 'ArrayBuffer'], [null, 'null'], ['', '']]) {
    await assert.rejects(voting.signer('a', mnemonic), { code: 'INVALID_ARGUMENT', message: new RegExp(`mnemonic.*${type}`) }, type);
  }
});
