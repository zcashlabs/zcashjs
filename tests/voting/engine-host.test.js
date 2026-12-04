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
// The rounds the scripted config authenticates: round ids are checked against them before any fetch (#426).
const AUTHENTICATED = ['aa', 'ab', 'bb'].map(b => ({ round_id: b.repeat(32), ea_pk: '' }));
const TESTNET = { identity: 'zcash-testnet', genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38' };
const CONFIG = `https://config.invalid/static.json?checksum=sha256:${'0'.repeat(64)}`;
const roundId = 'aa'.repeat(32);
const VOTING_RUNTIME = 7;
const encoder = new TextEncoder();
const frame = (status, text) => {
  const encoded = encoder.encode(text), out = new Uint8Array(6 + encoded.length);
  out[0] = status; out[1] = 2; new DataView(out.buffer).setUint32(2, encoded.length, true); out.set(encoded, 6);
  return out;
};
const ok = value => {
  if (value === undefined) return Uint8Array.of(0, 0);
  const bytes = encoder.encode(JSON.stringify(value)), out = new Uint8Array(6 + bytes.length);
  out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const bytes = value => {
  const out = new Uint8Array(6 + value.length);
  out[1] = 3; new DataView(out.buffer).setUint32(2, value.length, true); out.set(value, 6);
  return out;
};
const bytesResult = bytes;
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
    voting_config_resolve: () => ok({ authenticated_rounds: AUTHENTICATED, vote_servers: [{ url: 'https://vote.invalid' }] }),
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
    // The engine's own GET (#371): configs, rounds and the round list.
    voting_fetch: () => bytes(Uint8Array.of(1)),
    voting_fetch_cancel: () => Uint8Array.of(0, 4, 0),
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

test('a native engine also performs the config, round and round-list fetches; a signal cancels them (#371)', async () => {
  let pending;
  const engine = nativeEngine({
    advance: () => new Promise(resolve => setTimeout(() => resolve(ok({ quiescence: { kind: 'idle' } })), 10)),
    overrides: {
      voting_open_rounds: () => ok([]),
      voting_fetch: args => {
        const [, url] = decodeArgs(args);
        // The round list never answers until it is cancelled.
        if (url.endsWith('/rounds')) return new Promise(resolve => { pending = () => resolve(frame(1, `TRANSPORT_ERROR: ${url}: the run was cancelled`)); });
        return bytes(Uint8Array.of(1));
      },
      voting_fetch_cancel: () => { pending?.(); return Uint8Array.of(0, 4, 1); },
    },
  });
  await withGlobalFetch(() => assert.fail('React Native\'s fetch was used'), async () => {
    const voting = await open(engine);
    await voting.round(roundId);
    await voting.advance(roundId);
    const controller = new AbortController();
    const listing = voting.openRounds({ signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    // Fixed text, never the URL (#332, #434).
    await assert.rejects(listing, error => error.code === 'ABORTED' && !error.message.includes('invalid'));
  });
  const fetches = engine.calls.filter(c => c.name === 'voting_fetch');
  assert.deepEqual(fetches.map(c => c.args[1]), ['https://config.invalid/static.json', 'https://config.invalid/dynamic.json',
    `https://vote.invalid/shielded-vote/v1/round/${roundId}`, 'https://vote.invalid/shielded-vote/v1/rounds/overview',
    'https://vote.invalid/shielded-vote/v1/rounds']);
  assert.ok(fetches.every(c => c.runtime === 0 && c.args[2] === 30_000));
  assert.equal(new Set(fetches.map(c => c.args[0])).size, fetches.length, 'each GET has an id of its own');
  const cancels = engine.calls.filter(c => c.name === 'voting_fetch_cancel');
  assert.deepEqual(cancels.map(c => c.args[0]), [fetches.at(-1).args[0]]);
});

test('an aborted native GET rejects with fixed text, never the URL (#332, #434)', async () => {
  let pending;
  const engine = nativeEngine({ overrides: {
    voting_fetch: () => new Promise(resolve => { pending = () => resolve(frame(1, 'TRANSPORT_ERROR: cancelled')); }),
    voting_fetch_cancel: () => { pending?.(); return Uint8Array.of(0, 4, 1); },
  } });
  const fixed = error => {
    assert.equal(error.code, 'ABORTED');
    assert.equal(error.message, 'A voting request was aborted.');
    return true;
  };
  await withGlobalFetch(() => assert.fail('React Native\'s fetch was used'), async () => {
    const stopped = new AbortController();
    stopped.abort();
    await assert.rejects(open(engine, { signal: stopped.signal }), fixed);
    const controller = new AbortController();
    const opening = open(engine, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(opening, fixed);
  });
});

test('a native engine\'s GET failure reaches the app as TRANSPORT_ERROR; with options.fetch it is never used (#371)', async () => {
  const engine = nativeEngine({ advance: () => ok({ quiescence: { kind: 'idle' } }), overrides: {
    voting_fetch: args => frame(1, `TRANSPORT_ERROR: ${decodeArgs(args)[1]}: redirected.`) } });
  // The message is fixed text (#332); the engine's, which names the URL, is the cause.
  await assert.rejects(open(engine), error => {
    assert.equal(error.code, 'TRANSPORT_ERROR');
    assert.ok(!error.message.includes('config.invalid'));
    assert.match(String(error.cause?.message ?? error.cause), /https:\/\/config\.invalid\/static\.json: redirected\./);
    return true;
  });
  const fetched = [];
  const other = nativeEngine({ advance: () => ok({ quiescence: { kind: 'idle' } }) });
  const voting = await open(other, { fetch: async url => { fetched.push(url); return configFetch(); } });
  await voting.round(roundId);
  assert.ok(!other.calls.some(c => c.name === 'voting_fetch'));
  assert.equal(fetched.length, 3);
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
  // A transport that rejects with a plain Error, as the native module does, gives a VotingError (#332).
  const failing = nativeEngine({ overrides: { voting_hotkey_generate: () => { throw new Error('RESOURCE_LIMIT'); } } });
  await assert.rejects((await open(failing, { fetch: configFetch })).generateHotkey(),
    error => error.name === 'VotingError' && error.code === 'RESOURCE_LIMIT');
});
