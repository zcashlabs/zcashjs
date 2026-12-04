// Error codes, request options and secret handling against a scripted engine (#300).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { driverCalls, hostRequest } from './driver.js';
import { createVoting, isVotingError } from '../../packages/voting/index.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
// The rounds the scripted config authenticates: round ids are checked against them before any fetch (#426).
const AUTHENTICATED = ['aa', 'ab', 'bb'].map(b => ({ round_id: b.repeat(32), ea_pk: '' }));
const TESTNET = { identity: 'zcash-testnet', genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38' };
const CONFIG = `https://config.invalid/static.json?checksum=sha256:${'0'.repeat(64)}`;
const roundId = 'aa'.repeat(32);
const encoder = new TextEncoder();
const frame = (status, value) => {
  if (value === undefined) return Uint8Array.of(status, 0);
  const bytes = encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[0] = status; out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const ok = value => frame(0, value);
const failed = code => () => frame(1, code);

// Decodes the engine's argument frames (see packages/voting/index.js encodeArgs).
function decodeArgs(bytes) {
  const out = [], view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), text = new TextDecoder();
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at++];
    if (tag === 0) { out.push(null); continue; }
    const n = view.getUint32(at, true); at += 4;
    if (tag === 1) out.push(n);
    else { const chunk = bytes.subarray(at, at + n); at += n; out.push(tag === 2 ? text.decode(chunk) : chunk.slice()); }
  }
  return out;
}

function scripted(overrides = {}) {
  const calls = [];
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
    voting_round_trusted: () => ok({ title: 'round', proposals: [], status: 1 }),
    voting_round_ensure: () => ok(),
    voting_host_next: () => ok(),
    voting_advance: () => ok({ quiescence: { kind: 'no_work_left' } }),
    voting_close: () => ok(),
    ...overrides,
  };
  // The driver runs on its own thread: its outcome is polled (#296).
  Object.assign(answers, driverCalls(answers.voting_advance, answers.voting_track_shares));
  return { calls, start: async (_runtime, name, args) => { calls.push({ name, args, decoded: decodeArgs(args) }); return answers[name](args); } };
}
const wallet = { [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET };
const requests = [];
const fetch = async (url, init) => {
  requests.push({ url, init });
  return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(1) };
};
const open = engine => createVoting(wallet, { engine, config: CONFIG, network: 'testnet', walletId: 'w', fetch });
const input = { accountId: 'a', treeState: Uint8Array.of(1) };

test('engine codes reach the app only as documented codes, the same on every platform', async () => {
  const voting = await open(scripted({
    voting_setup_bundles: failed('NOT_ELIGIBLE: no spendable voting notes at snapshot height 7'),
    voting_eligibility: failed('STALE_HANDLE'),
    voting_ballot: failed('KEY_MISMATCH'),
    voting_advance: failed('SOMETHING_NEW: detail'),
  }));
  // Fixed messages; the engine's text is the cause (#332).
  await assert.rejects(voting.setupBundles(roundId, input), error => isVotingError(error) && error.code === 'NOT_ELIGIBLE'
    && !/spendable/.test(error.message) && /no spendable/.test(error.cause.message));
  await assert.rejects(voting.eligibility(roundId, input), error => error.code === 'CLOSED' && error.engineCode === 'STALE_HANDLE');
  await assert.rejects(voting.ballot(roundId, [{ proposalId: 1, option: 0 }]),
    error => error.code === 'STORAGE_ERROR' && error.engineCode === 'KEY_MISMATCH');
  await assert.rejects(voting.advance(roundId),
    error => error.code === 'VOTING_FAILED' && error.engineCode === 'SOMETHING_NEW' && error.message === 'The voting engine failed.'
      && error.cause.message === 'SOMETHING_NEW: detail');
  // An unsynced wallet and retryable engine failures have codes of their own (#348).
  const distinct = await open(scripted({
    voting_setup_bundles: failed('SYNC_REQUIRED: Invalid input: wallet is not synced to voting snapshot height 7. Fully scanned height is 0.'),
    voting_eligibility: failed('SYNC_REQUIRED: Invalid input: wallet is not synced to voting snapshot height 7. Fully scanned height is 0.'),
    voting_ballot: failed('RETRY_LATER: Voting database is busy: database is locked'),
  }));
  // Fixed messages, as for every code (#332): the engine's text is the cause.
  const fixed = (code, engineText) => error => isVotingError(error) && error.code === code
    && !/snapshot height 7|database is locked/.test(error.message) && engineText.test(error.cause.message);
  await assert.rejects(distinct.setupBundles(roundId, input), fixed('SYNC_REQUIRED', /not synced to voting snapshot height 7/));
  await assert.rejects(distinct.eligibility(roundId, input), fixed('SYNC_REQUIRED', /not synced to voting snapshot height 7/));
  await assert.rejects(distinct.ballot(roundId, [{ proposalId: 1, option: 0 }]), fixed('RETRY_LATER', /database is locked/));
  // The wallet's key authority keeps the wallet's own codes.
  const signer = await open(scripted({ signer_create_account: failed('SIGNER_REQUIRED: no key') }));
  await assert.rejects(signer.signer('a', 'abandon art'), error => isVotingError(error) && error.code === 'SIGNER_REQUIRED');
});

test('voting errors are VotingErrors with fixed messages: no URL, server or engine text (#332)', async () => {
  const secret = 'https://user:token@vote.invalid/private?k=SECRET';
  const leaks = error => [secret, 'vote.invalid', 'SECRET', 'token'].some(text => String(error.message).includes(text));
  const check = async (promise, code) => {
    const error = await promise.then(() => assert.fail('resolved'), error => error);
    assert.ok(isVotingError(error), `${code}: ${error?.stack}`);
    assert.equal(error.name, 'VotingError');
    assert.equal(error.code, code);
    assert.ok(!leaks(error), `${code}: ${error.message}`);
    return error;
  };
  // A fetch that fails with the URL in its own error: the error is the cause, not the message.
  const failing = async url => { throw new Error(`connect failed: ${url} ${secret}`); };
  const engine = scripted({ voting_config_static: () => ok({ dynamic_config_urls: [secret] }) });
  const refused = await check(createVoting(wallet, { engine, config: CONFIG, network: 'testnet', walletId: 'w', fetch: failing }),
    'TRANSPORT_ERROR');
  assert.match(refused.cause.message, /connect failed/);
  // An HTTP error keeps its status.
  const status = await check(createVoting(wallet, { engine: scripted(), config: CONFIG, network: 'testnet', walletId: 'w',
    fetch: async () => ({ ok: false, status: 503, headers: new Map() }) }), 'TRANSPORT_ERROR');
  assert.equal(status.status, 503);
  // Engine text, which may quote server data, stays in the cause.
  await check(open(scripted({ voting_config_resolve: failed(`CONFIG_INVALID: bad mirror ${secret}`) })), 'CONFIG_INVALID');
  const voting = await open(scripted({ voting_ballot: failed(`VOTING_FAILED ${secret}`) }));
  await check(voting.ballot(roundId, [{ proposalId: 1, option: 0 }]), 'VOTING_FAILED');
  // A transport that rejects with a plain Error, as the native module does, gives a VotingError too.
  const plain = scripted();
  const failingVoting = await open(plain);
  plain.start = async () => { throw new Error('RESOURCE_LIMIT'); };
  await check(failingVoting.eligibility(roundId, input), 'RESOURCE_LIMIT');
  plain.start = async () => { throw new Error(`engine fault at ${secret}`); };
  const fault = await check(failingVoting.eligibility(roundId, input), 'VOTING_FAILED');
  assert.match(fault.cause.message, /engine fault/);
  await check(failingVoting.ballot('nope', []), 'INVALID_ARGUMENT');
  assert.equal(isVotingError(new Error('x')), false);
  assert.equal(isVotingError(Object.assign(new Error('x'), { code: 'CLOSED', name: 'VotingError' })), false);
});

test('VotingErrorCode lists exactly the codes voting rejects with and the guide documents (#371)', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const quoted = text => [...text.matchAll(/'([A-Z_]+)'/g)].map(m => m[1]).sort();
  const union = /export type VotingErrorCode =([^;]+);/.exec(read('../../packages/voting/index.d.ts'))?.[1];
  const codes = /const CODES = new Set\(\[([^\]]+)\]\)/.exec(read('../../packages/voting/index.js'))?.[1];
  const guide = read('../../docs/api/voting.md');
  const table = guide.slice(guide.indexOf('## Errors'), guide.indexOf('\n## ', guide.indexOf('## Errors') + 1));
  const documented = [...table.matchAll(/^\| `([A-Z_]+)` \|/gm)].map(m => m[1]).sort();
  assert.ok(union && codes && documented.length);
  assert.deepEqual(quoted(union), quoted(codes));
  assert.deepEqual(quoted(union), documented);
});

test('close() resolves when the wallet or engine closed the voting database first', async () => {
  for (const answer of [failed('STALE_HANDLE'), failed('CLOSED')]) {
    await (await open(scripted({ voting_close: answer }))).close();
  }
  const engine = scripted();
  const voting = await open(engine);
  engine.start = async () => { throw Object.assign(new Error('voting engine closed'), { code: 'CLOSED' }); };
  await voting.close();
  await assert.rejects((await open(scripted({ voting_close: failed('RUNTIME_PANIC') }))).close(), { code: 'RUNTIME_PANIC' });
});

test('requests send no cookies or referrer', async () => {
  requests.length = 0;
  let served = false;
  const voting = await open(scripted({
    voting_host_next: () => {
      if (served) return ok();
      served = true;
      return hostRequest({ id: 1, method: 'POST', url: 'https://helper.invalid/x', headers: [], timeoutMs: 1000, maxResponseBytes: 64 },
        Uint8Array.of(0));
    },
    voting_host_reply: () => Uint8Array.of(0, 4, 1),
    voting_advance: () => new Promise(resolve => setTimeout(() => resolve(ok({ quiescence: { kind: 'no_work_left' } })), 50)),
  }));
  await voting.advance(roundId);
  assert.ok(requests.some(r => r.url === 'https://helper.invalid/x'), requests.map(r => r.url).join());
  for (const { url, init } of requests) {
    assert.equal(init.credentials, 'omit', url);
    assert.equal(init.referrerPolicy, 'no-referrer', url);
  }
});

test('the hotkey secret goes to the engine as bytes, never in the context, and every copy made is cleared', async () => {
  const engine = scripted();
  const voting = await open(engine);
  const hotkeySecret = new Uint8Array(64).fill(9);
  await voting.advance(roundId, { hotkeySecret });
  const call = engine.calls.find(c => c.name === 'voting_advance');
  assert.deepEqual(call.decoded[7], hotkeySecret);
  assert.doesNotMatch(call.decoded[8], /hotkey|0909/i);
  assert.ok(call.args.every(byte => byte === 0), 'the encoded arguments are cleared after the call');
  assert.ok(hotkeySecret.every(byte => byte === 9), 'the app\'s own bytes are left to the app');
  await voting.advance(roundId);
  assert.equal(engine.calls.filter(c => c.name === 'voting_advance')[1].decoded[7], null);
  await assert.rejects(voting.advance(roundId, { hotkeySecret: 'ab'.repeat(64) }), { code: 'INVALID_ARGUMENT', message: /hotkeySecret/ });

  const signer = scripted({ signer_create_account: () => ok({ signerToken: 5 }), signer_bind: () => ok() });
  const mnemonic = encoder.encode('abandon art');
  assert.equal(await (await open(signer)).signer('a', mnemonic), 5);
  const create = signer.calls.find(c => c.name === 'signer_create_account');
  assert.ok(create.args.every(byte => byte === 0));
  assert.equal(new TextDecoder().decode(mnemonic), 'abandon art');
});

test('the package imports before TextEncoder exists, as on React Native before the SDK', async () => {
  const saved = globalThis.TextEncoder;
  delete globalThis.TextEncoder;
  try {
    const fresh = await import(`../../packages/voting/index.js?lazy=${Date.now()}`);
    assert.equal(typeof fresh.createVoting, 'function');
  } finally { globalThis.TextEncoder = saved; }
});
