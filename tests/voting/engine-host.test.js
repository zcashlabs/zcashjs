// Voting against a native engine (#346, #348): the engine performs the driver's requests,
// and this side's config, round and round-list GETs, itself unless the app passes its own
// fetch; the host waits on the engine (voting_wait) instead of polling it on a timer; the
// calls that need no wallet run on the voting runtime, off runtime 0 (the JavaScript
// thread on React Native); and a new hotkey comes back as bytes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeArgs, driverCalls, hostRequest } from './driver.js';
import { createVoting } from '../../packages/voting/index.js';

const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
const TESTNET = { identity: 'zcash-testnet', genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38' };
const CONFIG = `https://config.invalid/static.json?checksum=sha256:${'0'.repeat(64)}`;
const roundId = 'aa'.repeat(32);
const VOTING_RUNTIME = 7;
const encoder = new TextEncoder();
const ok = value => {
  if (value === undefined) return Uint8Array.of(0, 0);
  const bytes = encoder.encode(JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const bytesResult = bytes => {
  const out = new Uint8Array(6 + bytes.length);
  out[1] = 3; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
/** voting_get's result: the status (u16 LE), then the body. */
const got = (status, body = Uint8Array.of(1)) => bytesResult(Uint8Array.from([status & 0xff, status >> 8, ...body]));
const configFetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) });

/**
 * A native engine (identity.votingHttp) whose driver runs `advance`. voting_wait resolves
 * once the run has ended or, with flag 1, has a request queued in `queue`; `calls` records
 * every call with its runtime.
 */
function nativeEngine({ advance, identity = { voting: true, votingHttp: true }, overrides = {} } = {}) {
  const calls = [], queue = [], waiters = new Set();
  const notify = () => { for (const waiter of [...waiters]) waiter(); };
  const driver = driverCalls(async (context, cancelled) => {
    try { return await advance(context, cancelled, { queue, notify }); } finally { setTimeout(notify, 0); }
  });
  const answers = {
    identity: () => ok(identity),
    voting_config_static: () => ok({ dynamic_config_urls: ['https://config.invalid/dynamic.json'] }),
    voting_config_resolve: () => ok({ authenticated_rounds: [], vote_servers: [{ url: 'https://vote.invalid' }] }),
    voting_open: () => Uint8Array.of(0, 1, 1, 0, 0, 0),
    voting_round_trusted: () => ok({ title: 'round', proposals: [], status: 1 }),
    voting_round_ensure: () => ok(),
    voting_host_next: () => {
      const next = queue.shift();
      return next ? hostRequest(next.meta, next.body) : ok();
    },
    voting_host_reply: args => {
      const [, id, meta, body] = decodeArgs(args);
      queue.replies?.(Number(id), JSON.parse(meta), body);
      return Uint8Array.of(0, 4, 1);
    },
    voting_wait: args => {
      const [channel, flags] = decodeArgs(args);
      const ready = () => { const run = driver.runs.get(channel); return !run || run.done || (flags === 1 && queue.length > 0); };
      if (ready()) return ok();
      return new Promise(resolve => {
        const waiter = () => { waiters.delete(waiter); resolve(ok()); };
        waiters.add(waiter);
      });
    },
    voting_get: () => got(200),
    voting_close: () => ok(),
    ...driver,
    ...overrides,
  };
  return {
    calls, queue,
    createRuntime: () => VOTING_RUNTIME,
    destroyRuntime: () => {},
    start: async (runtime, name, args) => {
      calls.push({ runtime, name, args: decodeArgs(args) });
      return answers[name](args);
    },
  };
}
const open = (engine, extra = {}) => createVoting({ [ENGINE]: { runtime: 1, generation: 1 }, network: TESTNET },
  { engine, config: CONFIG, network: 'testnet', walletId: 'w', ...extra });
const contextOf = call => JSON.parse(call.args.at(-1));
const withGlobalFetch = async (fetch, run) => {
  const saved = globalThis.fetch;
  globalThis.fetch = fetch;
  try { return await run(); } finally { globalThis.fetch = saved; }
};

test('a native engine performs the driver\'s requests itself; the host waits instead of polling (#346)', async () => {
  const engine = nativeEngine({ advance: () => new Promise(resolve => setTimeout(() => resolve(ok({ quiescence: { kind: 'idle' } })), 300)) });
  await withGlobalFetch(configFetch, async () => {
    const voting = await open(engine, { maxConcurrentRequests: 5 });
    const report = await voting.advance(roundId);
    assert.equal(report.quiescence.kind, 'idle');
    const started = engine.calls.find(c => c.name === 'voting_advance');
    assert.equal(contextOf(started).nativeHttp, true);
    assert.equal(contextOf(started).maxConcurrentRequests, 5);
    assert.ok(!engine.calls.some(c => c.name === 'voting_host_next'), 'nothing is served from JavaScript');
    // Woken by the driver's end, not a 10-200 ms timer: a handful of turns for a 300 ms run.
    const results = engine.calls.filter(c => c.name === 'voting_advance_result').length;
    assert.ok(results <= 3, `${results} voting_advance_result calls`);
    assert.ok(engine.calls.some(c => c.name === 'voting_wait' && c.args[1] === 0));
  });
});

test('with options.fetch, a native engine\'s requests go through it, still without polling (#346)', async () => {
  const replies = [];
  const engine = nativeEngine({ advance: async (_context, cancelled, { queue, notify }) => {
    await new Promise(resolve => setTimeout(resolve, 100));
    const body = Uint8Array.from({ length: 1_600_000 }, (_, i) => i & 0xff);
    let answered;
    const done = new Promise(resolve => { answered = resolve; });
    queue.replies = (id, meta, reply) => { replies.push({ id, meta, reply }); answered(); };
    queue.push({ meta: { id: 1, method: 'POST', url: 'https://pir.invalid/query', headers: [], timeoutMs: 60_000,
      maxResponseBytes: 8 * 1024 * 1024 }, body });
    notify();
    await Promise.race([done, cancelled]);
    return ok({ quiescence: { kind: 'idle' } });
  } });
  let sent;
  const fetch = async (url, init) => {
    if (!url.startsWith('https://pir.invalid')) return configFetch();
    sent = init.body;
    return new Response(Uint8Array.of(1, 2, 3), { status: 200 });
  };
  const voting = await open(engine, { fetch });
  const started = Date.now();
  await voting.advance(roundId);
  assert.ok(Date.now() - started < 2000);
  const context = contextOf(engine.calls.find(c => c.name === 'voting_advance'));
  assert.equal(context.nativeHttp, undefined, 'the app\'s fetch performs the requests');
  assert.equal(sent.length, 1_600_000);
  assert.deepEqual(replies.map(r => [r.meta.status, [...r.reply]]), [[200, [1, 2, 3]]]);
  // It waited for the request (flag 1) rather than polling for it on a timer.
  assert.ok(engine.calls.some(c => c.name === 'voting_wait' && c.args[1] === 1));
  const polls = engine.calls.filter(c => c.name === 'voting_host_next').length;
  assert.ok(polls <= 6, `${polls} voting_host_next calls`);
});

test('the per-turn calls, the static config and new hotkeys run on the voting runtime, off runtime 0 (#346, #348)', async () => {
  const engine = nativeEngine({
    advance: () => new Promise(resolve => setTimeout(() => resolve(ok({ quiescence: { kind: 'idle' } })), 50)),
    overrides: { voting_progress_next: () => ok(),
      voting_hotkey_generate: () => bytesResult(Uint8Array.from({ length: 107 }, (_, i) => i + 1)) },
  });
  const voting = await open(engine, { fetch: configFetch });
  await voting.advance(roundId, { onProgress: () => {} });
  const runtimes = name => [...new Set(engine.calls.filter(c => c.name === name).map(c => c.runtime))];
  await voting.generateHotkey();
  for (const name of ['voting_config_static', 'voting_config_resolve', 'voting_hotkey_generate', 'voting_host_next',
    'voting_advance_result', 'voting_progress_next']) {
    assert.deepEqual(runtimes(name), [VOTING_RUNTIME], name);
  }
  // Registering a wait or a cancellation does no work on the calling thread.
  assert.deepEqual(runtimes('voting_wait'), [0]);
  assert.deepEqual(runtimes('voting_advance'), [1], 'the wallet\'s own calls stay on its owner');
});

test('an engine without voting_wait (WebAssembly) keeps polling on a timer, and its requests stay in JavaScript', async () => {
  const engine = nativeEngine({ identity: { voting: true },
    advance: () => new Promise(resolve => setTimeout(() => resolve(ok({ quiescence: { kind: 'idle' } })), 100)) });
  await withGlobalFetch(configFetch, async () => {
    const voting = await open(engine);
    await voting.advance(roundId);
  });
  assert.equal(contextOf(engine.calls.find(c => c.name === 'voting_advance')).nativeHttp, undefined);
  assert.ok(!engine.calls.some(c => c.name === 'voting_wait'));
  assert.ok(engine.calls.some(c => c.name === 'voting_host_next'));
});

test('a stopped native run cancels the driver and waits for it to end (#297, #346)', async () => {
  const events = [];
  const engine = nativeEngine({ advance: async (_context, cancelled) => {
    await cancelled;
    await new Promise(resolve => setTimeout(resolve, 50));
    events.push('driver ended');
    return ok({ quiescence: { kind: 'idle' } });
  } });
  await withGlobalFetch(configFetch, async () => {
    const voting = await open(engine);
    const controller = new AbortController();
    const running = voting.advance(roundId, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(running.finally(() => events.push('advance settled')), { code: 'ABORTED' });
  });
  assert.deepEqual(events, ['driver ended', 'advance settled']);
  assert.equal(engine.calls.filter(c => c.name === 'voting_cancel').length, 1);
  assert.ok(engine.calls.filter(c => c.name === 'voting_advance_result').length <= 4);
});

test('without options.fetch, a native engine performs the config, round and round-list GETs too (#348)', async () => {
  const fetched = [];
  const engine = nativeEngine({ advance: async () => ok({ quiescence: { kind: 'idle' } }),
    overrides: { voting_open_rounds: () => ok([]) } });
  await withGlobalFetch(async url => { fetched.push(url); return configFetch(); }, async () => {
    const voting = await open(engine);
    await voting.advance(roundId);
    await voting.openRounds();
  });
  assert.deepEqual(fetched, [], 'nothing went through fetch');
  const gets = engine.calls.filter(c => c.name === 'voting_get');
  assert.deepEqual(gets.map(c => c.args[0]), ['https://config.invalid/static.json', 'https://config.invalid/dynamic.json',
    `https://vote.invalid/shielded-vote/v1/round/${roundId}`, 'https://vote.invalid/shielded-vote/v1/rounds/overview',
    'https://vote.invalid/shielded-vote/v1/rounds']);
  assert.ok(gets.every(c => c.runtime === 0 && c.args[1] === 30_000 && c.args[2] === 64 * 1024 * 1024));
  // A redirect is never followed, an HTTP error or a failed request is a TRANSPORT_ERROR naming the URL.
  for (const [answer, message] of [[() => got(302), /static\.json: redirected/], [() => got(404), /static\.json: HTTP 404/],
    [() => bytesResult(Uint8Array.of(200)), /static\.json: Malformed engine result/]]) {
    const failing = nativeEngine({ overrides: { voting_get: answer } });
    await assert.rejects(open(failing), { code: 'TRANSPORT_ERROR', message });
  }
  const refused = nativeEngine({ overrides: { voting_get: () => {
    const text = encoder.encode('TRANSPORT_ERROR: connection refused'), out = new Uint8Array(6 + text.length);
    out[0] = 1; out[1] = 2; new DataView(out.buffer).setUint32(2, text.length, true); out.set(text, 6);
    return out;
  } } });
  await assert.rejects(open(refused), { code: 'TRANSPORT_ERROR', message: /static\.json: connection refused/ });
  // With the app's own fetch, every request goes through it.
  const own = nativeEngine();
  const viaFetch = [];
  await open(own, { fetch: async url => { viaFetch.push(url); return configFetch(); } });
  assert.ok(!own.calls.some(c => c.name === 'voting_get'));
  assert.equal(viaFetch.length, 2);
});

test('generateHotkey() returns bytes and clears every copy but the caller\'s (#348)', async () => {
  const raw = [];
  const secret = Uint8Array.from({ length: 64 }, (_, i) => i + 1), address = Uint8Array.from({ length: 43 }, (_, i) => 200 - i);
  const engine = nativeEngine({ overrides: { voting_hotkey_generate: () => {
    const result = bytesResult(Uint8Array.from([...secret, ...address]));
    raw.push(result);
    return result;
  } } });
  const voting = await open(engine, { fetch: configFetch });
  const hotkey = await voting.generateHotkey();
  assert.deepEqual([...hotkey.secret], [...secret]);
  assert.deepEqual([...hotkey.address], [...address]);
  assert.ok(raw[0].every(byte => byte === 0), 'the engine\'s result is cleared');
  hotkey.secret.fill(0);
  assert.ok(hotkey.secret.every(byte => byte === 0), 'the caller can clear its secret');
  const malformed = nativeEngine({ overrides: { voting_hotkey_generate: () => bytesResult(new Uint8Array(64).fill(5)) } });
  await assert.rejects((await open(malformed, { fetch: configFetch })).generateHotkey(), { code: 'PROTOCOL_MISMATCH' });
});
