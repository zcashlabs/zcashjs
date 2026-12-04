// advance() against a scripted engine: a driver failure while the loop is between
// requests rejects advance() instead of escaping as an unhandled rejection (#101).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoting } from '../../packages/voting/index.js';
import { driverCalls, hostRequest } from './driver.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
// The rounds the scripted config authenticates: round ids are checked against them before any fetch (#426).
const AUTHENTICATED = ['aa', 'ab', 'bb'].map(b => ({ round_id: b.repeat(32), ea_pk: '' }));
// The wallet's network: the SDK's testnet preset, known by its genesis block (#211).
const TESTNET = { identity: 'zcash-testnet', genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38' };
// A static config source pinned by its checksum (#189); the scripted engines never check it.
const CONFIG = `https://config.invalid/static.json?checksum=sha256:${'0'.repeat(64)}`;
const encoder = new TextEncoder();
const frame = (status, text) => {
  if (text === undefined) return Uint8Array.of(status, 0);
  const bytes = encoder.encode(text), out = new Uint8Array(6 + bytes.length);
  out[0] = status; out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const ok = value => frame(0, value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value));

function scriptedEngine({ advance, detach = false }) {
  const answers = {
    identity: () => ok({ voting: true }),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => { const out = Uint8Array.of(0, 1, 1, 0, 0, 0); return out; },
    voting_round_trusted: () => ok({ title: 'round', proposals: [] }),
    voting_round_ensure: () => ok(),
    voting_host_next: () => ok(),
    voting_close: () => ok(),
    ...driverCalls(advance, advance, { detach }),
  };
  return { start: async (_runtime, name, args) => answers[name](args) };
}

test('a driver failure between host requests rejects advance (#101)', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const engine = scriptedEngine({ advance: () => new Promise((_, reject) =>
      setTimeout(() => reject(Object.assign(new Error('INVALID_ARGUMENT'), { code: 'INVALID_ARGUMENT' })), 25)) });
    const wallet = { [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET };
    const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
    const voting = await createVoting(wallet, { engine, config: CONFIG, network: 'testnet',
      walletId: 'w', fetch });
    await assert.rejects(voting.advance('aa'.repeat(32)), { code: 'INVALID_ARGUMENT' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// Decodes the engine's argument frames (see packages/voting/index.js encodeArgs).
function decodeArgs(bytes) {
  const out = [], view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), text = new TextDecoder();
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at++];
    if (tag === 0) { out.push(undefined); continue; }
    const n = view.getUint32(at, true); at += 4;
    if (tag === 1) out.push(n);
    else { const chunk = bytes.subarray(at, at + n); at += n; out.push(tag === 2 ? text.decode(chunk) : chunk); }
  }
  return out;
}

test('each advance() polls only its own request channel (#109)', async () => {
  const polled = [], contexts = [];
  const engine = scriptedEngine({ advance: () => new Promise(resolve => setTimeout(() => resolve(ok({ quiescence: { kind: 'idle' } })), 60)) });
  const start = engine.start;
  engine.start = async (runtime, name, args) => {
    if (name === 'voting_host_next') polled.push(decodeArgs(args)[0]);
    if (name === 'voting_advance') contexts.push(JSON.parse(decodeArgs(args).at(-1)).channel);
    return start(runtime, name, args);
  };
  const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
  const open = walletId => createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId, fetch });
  const [a, b] = [await open('a'), await open('b')];
  await Promise.all([a.advance('aa'.repeat(32)), b.advance('bb'.repeat(32))]);
  assert.equal(contexts.length, 2);
  assert.notEqual(contexts[0], contexts[1]);
  for (const channel of contexts) assert.match(channel, /^[0-9a-z]{8,}-\d+$/, 'a per-instance prefix and a count');
  assert.ok(polled.length > 0);
  assert.ok(polled.every(channel => contexts.includes(channel)), 'polls used only the runs\' own channels');
  assert.ok(contexts.every(channel => polled.includes(channel)), 'each run polled its own channel');
});

test('advance() names the delegation after the round title by default (#148)', async () => {
  const contexts = [];
  const engine = scriptedEngine({ advance: () => ok({ quiescence: { kind: 'idle' } }) });
  const start = engine.start;
  engine.start = async (runtime, name, args) => {
    if (name === 'voting_advance') contexts.push(JSON.parse(decodeArgs(args).at(-1)));
    return start(runtime, name, args);
  };
  const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });
  const delegation = { accountId: 'a', signerToken: 1, treeState: Uint8Array.of(1) };
  await voting.advance('aa'.repeat(32), { delegation });
  await voting.advance('aa'.repeat(32), { delegation: { ...delegation, roundName: 'custom' } });
  assert.deepEqual(contexts.map(c => c.delegation.roundName), ['round', 'custom']);
});

// A driver that keeps asking for one request after another until a reply is refused
// before dispatch, as a stopped run's are; `events` records the order things happen in.
function requestingEngine(events) {
  let id = 0, refused, end;
  const ended = new Promise(resolve => { end = resolve; });
  const engine = scriptedEngine({ advance: async () => {
    await new Promise(resolve => { refused = resolve; });
    events.push('driver ended');
    end();
    return ok({ quiescence: { kind: 'idle' } });
  } });
  const start = engine.start;
  engine.start = async (runtime, name, args) => {
    if (name === 'voting_host_next') {
      return hostRequest({ id: ++id, method: 'GET', url: 'https://helper.invalid/', headers: [], timeoutMs: 60_000,
        maxResponseBytes: 1024 });
    }
    if (name === 'voting_host_reply') {
      if (JSON.parse(decodeArgs(args)[2]).failure === 'before') refused();
      return Uint8Array.of(0, 4, 1);
    }
    if (name === 'voting_close') { events.push('voting_close'); return ok(); }
    return start(runtime, name, args);
  };
  return { engine, ended };
}
// Config and round fetches answer at once; helper requests wait for their signal.
const hangingFetch = async (url, init) => {
  if (!url.startsWith('https://helper.invalid')) return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
  return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
};
const openVoting = (engine, extra = {}) => createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
  config: CONFIG, network: 'testnet', walletId: 'w', fetch: hangingFetch, ...extra });

test('advance({ signal }) stops the run and rejects once the driver has ended (#151)', async () => {
  const events = [];
  const { engine } = requestingEngine(events);
  const voting = await openVoting(engine);
  const controller = new AbortController();
  const running = voting.advance('aa'.repeat(32), { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(running.finally(() => events.push('advance settled')), { code: 'ABORTED' });
  assert.deepEqual(events, ['driver ended', 'advance settled']);
  const aborted = AbortSignal.abort();
  await assert.rejects(voting.advance('aa'.repeat(32), { signal: aborted }), { code: 'ABORTED' });
});

test('close() stops a running advance() and closes only after its driver ends (#151)', async () => {
  const events = [];
  const { engine } = requestingEngine(events);
  const voting = await openVoting(engine);
  const running = voting.advance('aa'.repeat(32));
  await new Promise(resolve => setTimeout(resolve, 20));
  await voting.close();
  await assert.rejects(running, { code: 'CLOSED' });
  assert.deepEqual(events, ['driver ended', 'voting_close']);
  assert.throws(() => voting.rounds(), { code: 'CLOSED' });
  await assert.rejects(voting.generateHotkey(), { code: 'CLOSED' });
});

test('a failing host call does not abandon the driver (#151)', async () => {
  const events = [];
  const engine = scriptedEngine({ advance: () => new Promise(resolve => setTimeout(() => {
    events.push('driver ended');
    resolve(ok({ quiescence: { kind: 'idle' } }));
  }, 30)) });
  const start = engine.start;
  engine.start = async (runtime, name, args) => {
    if (name === 'voting_host_next') throw Object.assign(new Error('engine refused'), { code: 'INVALID_ARGUMENT' });
    return start(runtime, name, args);
  };
  const voting = await openVoting(engine);
  await assert.rejects(voting.advance('aa'.repeat(32)).finally(() => events.push('advance settled')), /engine refused/);
  assert.deepEqual(events, ['driver ended', 'advance settled']);
});

test('the createVoting signal only covers createVoting (#151)', async () => {
  const controller = new AbortController();
  const voting = await openVoting(scriptedEngine({ advance: () => ok({ quiescence: { kind: 'idle' } }) }), {
    signal: controller.signal,
    fetch: async (url, init) => {
      if (init.signal?.aborted) throw new Error('aborted');
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
    },
  });
  controller.abort();
  assert.equal((await voting.round('aa'.repeat(32))).title, 'round');
});

// A driver that ends only on a timer, 100 ms after the run is stopped, on an engine whose
// calls settle through microtasks alone. `requests` makes it ask for a request on every poll
// (which hangingFetch holds until the stop).
// Polls past a guard fail the run instead of hanging the test.
function timerDriver({ requests }) {
  const polls = { before: 0, after: 0 };
  let stopped = false, end;
  const engine = scriptedEngine({ advance: () => new Promise(resolve => { end = resolve; }) });
  const start = engine.start;
  engine.start = (runtime, name, args) => {
    if (name === 'voting_host_next') {
      if (stopped && ++polls.after > 1000) return Promise.reject(Object.assign(new Error('busy-polled'), { code: 'BUSY' }));
      if (!stopped) polls.before++;
      return Promise.resolve(requests ? hostRequest({ id: 1, method: 'GET', url: 'https://helper.invalid/', headers: [],
        timeoutMs: 60_000, maxResponseBytes: 1024 }) : ok());
    }
    if (name === 'voting_host_reply') return Promise.resolve(Uint8Array.of(0, 4, 1));
    return start(runtime, name, args);
  };
  const stop = () => {
    stopped = true;
    setTimeout(() => end(ok({ quiescence: { kind: 'idle' } })), 100);
  };
  return { engine, polls, stop };
}

for (const requests of [false, true]) {
  test(`a stopped advance() waits on timers between polls${requests ? ' while refusing requests' : ''} (#194)`, async () => {
    const { engine, polls, stop } = timerDriver({ requests });
    const voting = await openVoting(engine);
    const controller = new AbortController();
    const running = voting.advance('aa'.repeat(32), { signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 50));
    stop();
    controller.abort();
    await assert.rejects(running, { code: 'ABORTED' });
    assert.ok(polls.before > 0);
    assert.ok(polls.after <= 15, `${polls.after} polls in the 100 ms after the stop`);
  });
}

// zcash_voting's helper delivery puts many requests in flight at once, each waiting only
// until its own deadline: here 16 helper posts of 500 ms each, with a 2 s deadline (#294).
function burstEngine({ count = 16, deadlineMs = 2000 } = {}) {
  const queued = [], late = [], calls = [];
  let replies = 0, allReplied;
  const done = new Promise(resolve => { allReplied = resolve; });
  const engine = scriptedEngine({ advance: async (_context, cancelled) => {
    const started = Date.now();
    for (let id = 1; id <= count; id++) {
      queued.push({ id, at: Date.now(), request: { id, method: 'POST', url: `https://helper.invalid/share/${id}`, headers: [],
        timeoutMs: deadlineMs, maxResponseBytes: 1024 }, body: encoder.encode('{}') });
    }
    await Promise.race([done, cancelled]);
    return ok({ quiescence: { kind: 'idle' }, elapsedMs: Date.now() - started });
  } });
  const sent = new Map();
  const start = engine.start;
  engine.start = async (runtime, name, args) => {
    calls.push(name);
    if (name === 'voting_host_next') {
      const next = queued.shift();
      if (!next) return ok();
      sent.set(next.id, next.at);
      return hostRequest(next.request, next.body);
    }
    if (name === 'voting_host_reply') {
      const [, id] = decodeArgs(args);
      if (Date.now() - sent.get(Number(id)) > deadlineMs) late.push(Number(id));
      if (++replies === count) allReplied();
      return Uint8Array.of(0, 4, 1);
    }
    return start(runtime, name, args);
  };
  return { engine, late, calls };
}
function slowFetch(ms, stats) {
  return async (url, init) => {
    if (!url.startsWith('https://helper.invalid')) return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
    stats.started++;
    stats.max = Math.max(stats.max, ++stats.active);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        init.signal.addEventListener('abort', () => { clearTimeout(timer); stats.aborted++; reject(new Error('aborted')); });
      });
      return new Response('{}');
    } finally { stats.active--; }
  };
}

test('advance() performs the engine\'s requests concurrently, each answered within its deadline (#294)', async () => {
  const { engine, late } = burstEngine();
  const stats = { active: 0, max: 0, started: 0, aborted: 0 };
  const voting = await openVoting(engine, { fetch: slowFetch(500, stats) });
  const started = Date.now();
  const report = await voting.advance('aa'.repeat(32));
  const totalMs = Date.now() - started;
  assert.equal(report.quiescence.kind, 'idle');
  assert.equal(stats.started, 16);
  assert.ok(stats.max > 1, `at most ${stats.max} request in flight`);
  assert.deepEqual(late, [], 'no reply past its deadline');
  assert.ok(totalMs < 2000, `${totalMs} ms`);
});

test('options.maxConcurrentRequests caps the requests in flight (#294)', async () => {
  const { engine, late } = burstEngine({ count: 8, deadlineMs: 10_000 });
  const stats = { active: 0, max: 0, started: 0, aborted: 0 };
  const voting = await openVoting(engine, { fetch: slowFetch(50, stats), maxConcurrentRequests: 3 });
  await voting.advance('aa'.repeat(32));
  assert.equal(stats.max, 3);
  assert.equal(stats.started, 8);
  assert.deepEqual(late, []);
  for (const bad of [0, 1.5, 257, '4']) {
    await assert.rejects(openVoting(engine, { maxConcurrentRequests: bad }), { code: 'INVALID_ARGUMENT' });
  }
});

test('a stopped advance() cancels the driver, aborts what is in flight and performs nothing more (#294, #297)', async () => {
  const { engine, calls } = burstEngine({ count: 32, deadlineMs: 60_000 });
  const stats = { active: 0, max: 0, started: 0, aborted: 0 };
  const voting = await openVoting(engine, { fetch: slowFetch(60_000, stats) });
  const controller = new AbortController();
  const running = voting.advance('aa'.repeat(32), { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(stats.started, 16, 'the default cap');
  const stoppedAt = Date.now();
  controller.abort();
  await assert.rejects(running, { code: 'ABORTED' });
  assert.ok(Date.now() - stoppedAt < 1000, `${Date.now() - stoppedAt} ms to stop`);
  assert.equal(stats.aborted, 16, 'every request in flight was aborted');
  assert.equal(stats.started, 16, 'nothing was performed after the stop');
  assert.equal(calls.filter(name => name === 'voting_cancel').length, 1, 'the driver was cancelled once');
});

test('advance() rejects at once when stopped, and close() does not wait, while a proof finishes (#366)', async () => {
  // The native engine detaches from a cancelled run: the proof in progress (which
  // zcash_voting cannot interrupt) finishes on its worker and is kept for the next run.
  const persisted = [];
  const proofs = [];
  const engine = scriptedEngine({ detach: true, advance: () => {
    const proof = new Promise(resolve => setTimeout(() => {
      persisted.push('proof');
      resolve(ok({ quiescence: { kind: 'cancelled' } }));
    }, 1500));
    proofs.push(proof);
    return proof;
  } });
  const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });

  const controller = new AbortController();
  const running = voting.advance('aa'.repeat(32), { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 50));
  let asked = Date.now();
  controller.abort();
  await assert.rejects(running, { code: 'ABORTED' });
  assert.ok(Date.now() - asked < 500, `advance() rejected ${Date.now() - asked} ms after the abort`);

  const closing = voting.advance('aa'.repeat(32));
  await new Promise(resolve => setTimeout(resolve, 50));
  asked = Date.now();
  await voting.close();
  await assert.rejects(closing, { code: 'CLOSED' });
  assert.ok(Date.now() - asked < 500, `close() took ${Date.now() - asked} ms`);
  assert.deepEqual(persisted, [], 'both proofs were still running');

  await Promise.all(proofs);
  assert.deepEqual(persisted, ['proof', 'proof'], 'and both finished');
});

test('whenProofsSaved() resolves once the proofs stopped runs left running are saved, before or after close() (#426)', async () => {
  const persisted = [];
  const engine = scriptedEngine({ detach: true, advance: () => new Promise(resolve => setTimeout(() => {
    persisted.push('proof');
    resolve(ok({ quiescence: { kind: 'cancelled' } }));
  }, 400)) });
  const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });
  const voting = await createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET }, { engine,
    config: CONFIG, network: 'testnet', walletId: 'w', fetch });
  await voting.whenProofsSaved();                       // nothing stopped yet

  const controller = new AbortController();
  const running = voting.advance('aa'.repeat(32), { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 50));
  controller.abort();
  await assert.rejects(running, { code: 'ABORTED' });
  assert.deepEqual(persisted, [], 'advance() rejected while the proof ran');
  const waiting = new AbortController();
  const stopped = voting.whenProofsSaved({ signal: waiting.signal });
  waiting.abort();
  await assert.rejects(stopped, { code: 'ABORTED' });
  await voting.whenProofsSaved();
  assert.deepEqual(persisted, ['proof'], 'it resolved once the proof was saved');

  const closing = voting.advance('aa'.repeat(32));
  await new Promise(resolve => setTimeout(resolve, 50));
  await voting.close();
  await assert.rejects(closing, { code: 'CLOSED' });
  assert.deepEqual(persisted, ['proof'], 'close() did not wait');
  await voting.whenProofsSaved();
  assert.deepEqual(persisted, ['proof', 'proof'], 'after close() too');
});
