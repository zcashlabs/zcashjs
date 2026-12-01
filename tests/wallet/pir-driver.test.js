// #88: the host side of the poll-driven PIR bridge.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runPirTask } from '../../dist/src/wallet/pir.js';

const session = steps => {
  const calls = { step: [], cancel: [] };
  return { calls, pir: {
    step: async args => { calls.step.push(args); return steps.shift()(args); },
    cancel: async args => { calls.cancel.push(args); },
  } };
};
const request = (id, extra = {}) => ({ id, method: 'GET', url: `https://pir.example/${id}`, body: '', maxBytes: 16, ...extra });

test('requests in one step are fetched together and answered by id (#88)', async () => {
  let inFlight = 0, peak = 0;
  const fetch = async (url, init) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 10));
    inFlight--;
    if (url.endsWith('/2')) return new Response(null, { status: 503 });
    if (url.endsWith('/3')) { assert.equal(init.method, 'POST'); assert.deepEqual([...new Uint8Array(init.body)], [0xab]); }
    return new Response(new Uint8Array([1, 2, 3]));
  };
  const s = session([() => ({ task: 7, done: { state: 'mined', height: 9 } })]);
  const first = { task: 7, requests: [request(1), request(2), request(3, { method: 'POST', body: 'ab' })] };
  assert.deepEqual(await runPirTask(s, first, { fetch }), { state: 'mined', height: 9 });
  assert.equal(peak, 3, 'fetched in parallel');
  assert.deepEqual(s.calls.step[0].answers, [{ id: 1, body: '010203' }, { id: 2, status: 503 }, { id: 3, body: '010203' }]);
  assert.equal(s.calls.cancel.length, 0);
});

test('an oversized response or an abort cancels the task (#88)', async () => {
  const big = session([]);
  await assert.rejects(runPirTask(big, { task: 1, requests: [request(1, { maxBytes: 2 })] },
    { fetch: async () => new Response(new Uint8Array(5)) }), { code: 'RESOURCE_LIMIT' });
  assert.deepEqual(big.calls.cancel, [{ task: 1 }]);
  const controller = new AbortController();
  const aborted = session([]);
  const fetch = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const run = runPirTask(aborted, { task: 2, requests: [request(1)] }, { fetch, signal: controller.signal });
  controller.abort();
  await assert.rejects(run, { code: 'ABORTED' });
  assert.deepEqual(aborted.calls.cancel, [{ task: 2 }]);
  // Plain-HTTP or malformed requests from the engine are refused.
  await assert.rejects(runPirTask(session([]), { task: 3, requests: [request(1, { url: 'http://x' })] },
    { fetch: async () => new Response('') }), { code: 'PROTOCOL_MISMATCH' });
});

import { runReceiverRound } from '../../dist/src/wallet/pir.js';

function receiverSession({ begins, outcomes }) {
  const calls = [];
  const done = { task: 1, done: {} };
  return { calls, pir: {
    step: async () => done, cancel: async () => {},
    receiverEnable: async () => { calls.push('enable'); },
    receiverCapture: async () => { calls.push('capture'); return done; },
    receiverBegin: async () => { calls.push('begin'); return begins.shift(); },
    receiverLookup: async ({ index }) => { calls.push(`lookup${index}`); return done; },
    receiverRecord: async () => ({ outcome: outcomes.shift() }),
    receiverEnd: async () => { calls.push('end'); },
  } };
}
const begin = (lookups, extra = {}) => ({ enabled: true, upgradeRequired: false, lookups, awaitingAdmission: 0,
  waitsForRetry: false, waitsForPublication: false, ...extra });

test('a receiver round looks up every due step and keeps going while full batches stay due (#88)', async () => {
  const s = receiverSession({ begins: [begin(4), begin(1, { awaitingAdmission: 2 })],
    outcomes: ['recorded', 'deferred', 'recorded', 'stale', 'recorded'] });
  const round = await runReceiverRound(s, { accountId: 'a', origin: 'https://pir.example' }, { fetch: async () => new Response('') });
  assert.deepEqual({ ...round }, { recorded: 3, deferred: 1, upgradeRequired: false, awaitingAdmission: 2,
    waitsForRetry: false, waitsForPublication: false });
  assert.deepEqual(s.calls, ['enable', 'capture', 'begin', 'lookup0', 'lookup1', 'lookup2', 'lookup3',
    'capture', 'begin', 'lookup0', 'end']);
});

test('a changed publication recaptures once; a required upgrade stops the round (#88)', async () => {
  const recapture = receiverSession({ begins: [begin(1), begin(1)], outcomes: ['recapture', 'recorded'] });
  assert.equal((await runReceiverRound(recapture, { accountId: 'a', origin: 'https://p' })).recorded, 1);
  assert.equal(recapture.calls.filter(c => c === 'capture').length, 2);
  const upgrade = receiverSession({ begins: [begin(0, { upgradeRequired: true })], outcomes: [] });
  assert.equal((await runReceiverRound(upgrade, { accountId: 'a', origin: 'https://p' })).upgradeRequired, true);
  assert.deepEqual(upgrade.calls, ['enable', 'capture', 'begin', 'end']);
});

import { runEnhancePass } from '../../dist/src/wallet/pir.js';

function enhanceSession({ accept, apply }) {
  const calls = [];
  const done = { task: 1, done: {} };
  return { calls, pir: { step: async () => done, cancel: async () => {},
    enhanceManifest: async () => { calls.push('manifest'); return done; },
    enhanceAccept: async () => { calls.push('accept'); return accept; },
    enhanceQuery: async () => { calls.push('query'); return done; },
    enhanceApply: async () => { calls.push('apply'); return apply; },
    enhanceEnd: async () => { calls.push('end'); },
  } };
}

test('an Enhance pass queries and applies only after the wallet accepts the manifest (#88)', async () => {
  const s = enhanceSession({ accept: { state: 'accepted', queries: 3 }, apply: { applied: 3 } });
  assert.deepEqual(await runEnhancePass(s, 'https://pir.example'), { applied: 3, state: 'accepted' });
  assert.deepEqual(s.calls, ['manifest', 'accept', 'query', 'apply', 'end']);
  for (const accept of [{ state: 'waitingForScanning' }, { state: 'mismatch' }, { state: 'accepted', queries: 0 }]) {
    const skip = enhanceSession({ accept, apply: null });
    assert.equal((await runEnhancePass(skip, 'https://p')).applied, 0);
    assert.deepEqual(skip.calls, ['manifest', 'accept', 'end'], 'nothing is queried');
  }
  const failed = enhanceSession({ accept: { state: 'accepted', queries: 1 }, apply: { applied: 0, error: 'TRANSPORT_ERROR' } });
  await assert.rejects(runEnhancePass(failed, 'https://p'), error => error.code === 'TRANSPORT_ERROR' && error.retryable);
  assert.equal(failed.calls.at(-1), 'end');
});

test('a stalled request times out and a failure stops its siblings (#88)', async () => {
  const s = session([args => ({ task: args.task, done: args.answers })]);
  const stall = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const answers = await runPirTask(s, { task: 1, requests: [request(1)] }, { fetch: stall, timeoutMs: 30 });
  assert.deepEqual(answers, [{ id: 1, unavailable: true }], 'a timeout is an unavailable answer, not a hang');
  let siblingAborted = false;
  const fetch = async (url, init) => {
    if (url.endsWith('/1')) return new Response(new Uint8Array(5));
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => { siblingAborted = true; reject(init.signal.reason); }));
  };
  await assert.rejects(runPirTask(session([]), { task: 2, requests: [request(1, { maxBytes: 2 }), request(2)] }, { fetch }),
    { code: 'RESOURCE_LIMIT' });
  assert.equal(siblingAborted, true);
});
