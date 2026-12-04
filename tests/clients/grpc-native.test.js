// React Native's native gRPC transport (#217) over a scripted stand-in for the native
// library, and which wire each platform selects. The real library runs in
// tests/react-native (and bindings/crates/native/tests/grpc.rs).
import assert from 'node:assert/strict';
import test from 'node:test';
const { grpcWire } = await import('../../dist/src/grpc.js');
const { createGrpcNativeTransport, nativeGrpcAvailable } = await import('../../dist/src/clients/grpc-native.js');
const { isGrpcNotFound } = await import('../../dist/src/clients/grpc-status.js');

test('a supplied fetch selects gRPC-Web; React Native uses native gRPC only when the library carries it', () => {
  let asked = 0;
  const has = value => () => { asked++; return value; };
  assert.equal(grpcWire('node', false, has(true)), 'node');
  assert.equal(grpcWire('node', true, has(true)), 'grpc-web');
  assert.equal(grpcWire('browser', false, has(true)), 'grpc-web');
  assert.equal(grpcWire('browser', true, has(true)), 'grpc-web');
  assert.equal(grpcWire('react-native', true, has(true)), 'grpc-web');
  assert.equal(asked, 0, 'the native library is consulted only on React Native without a fetch');
  assert.equal(grpcWire('react-native', false, has(true)), 'native');
  assert.equal(grpcWire('react-native', false, has(false)), 'grpc-web');
  assert.equal(asked, 2);
});

// ---- a scripted native library ------------------------------------------------------

const ok = value => {
  if (value === undefined) return Uint8Array.of(0, 0);
  if (typeof value === 'number') { const b = new Uint8Array(6); b[1] = 1; new DataView(b.buffer).setUint32(2, value, true); return b; }
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const b = new Uint8Array(6 + bytes.length); b[1] = typeof value === 'string' ? 2 : 3;
  new DataView(b.buffer).setUint32(2, bytes.length, true); b.set(bytes, 6); return b;
};
const error = code => { const b = ok(code); b[0] = 1; return b; };
const batch = (...messages) => ok(Uint8Array.from(messages.flatMap(m => [m.length, 0, 0, 0, ...m])));
function decodeArgs(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = [];
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at];
    if (tag === 0) { out.push(undefined); at += 1; } else if (tag === 1) { out.push(view.getUint32(at + 1, true)); at += 5; } else {
      const n = view.getUint32(at + 1, true), body = bytes.slice(at + 5, at + 5 + n);
      out.push(tag === 2 ? new TextDecoder().decode(body) : body); at += 5 + n;
    }
  }
  return out;
}
/** `replies` answer successive grpc_next calls: result bytes, or a promise of them. */
function library(replies = [], { identity = { grpc: true } } = {}) {
  const log = [];
  return {
    log,
    call(runtime, name, args) {
      assert.equal(runtime, 0);
      log.push([name, ...decodeArgs(args)]);
      if (name === 'identity') return ok(JSON.stringify(identity));
      if (name === 'grpc_open') return ok(7);
      if (name === 'grpc_cancel') return ok();
      throw Error(name);
    },
    start(runtime, name, args) {
      assert.equal(name, 'grpc_next');
      log.push([name, ...decodeArgs(args)]);
      return Promise.resolve(replies.shift() ?? error('CLOSED'));
    },
    createRuntime() { return 1; },
    destroyRuntime() {},
  };
}
const options = (extra = {}) => ({ timeoutMs: 1500, limits: { messageBytes: 1024, totalBytes: 4096 }, ...extra });
const collect = async iterable => { const out = []; for await (const value of iterable) out.push([...value]); return out; };

test('the native library is asked for gRPC through its identity', () => {
  assert.equal(nativeGrpcAvailable(library()), true);
  assert.equal(nativeGrpcAvailable(library([], { identity: { wallet: true } })), false);
  assert.equal(nativeGrpcAvailable({ call() { throw Error('no'); } }), false);
});

test('unary and stream calls open with the method, timing kind, limits and metadata', async () => {
  const native = library([batch([8, 1]), ok()]);
  const transport = createGrpcNativeTransport(native, 'https://testnet.zec.rocks:443',
    options({ headers: async () => ({ 'x-api-key': 'k' }) }));
  assert.deepEqual([...await transport.unary({ method: 'GetLightdInfo', request: new Uint8Array([1, 2]) })], [8, 1]);
  const [open] = native.log;
  assert.deepEqual(open.slice(0, 3), ['grpc_open', 'https://testnet.zec.rocks:443', 'GetLightdInfo']);
  assert.deepEqual([...open[3]], [1, 2]);
  assert.deepEqual(open.slice(4), ['{"x-api-key":"k"}', 1500, 0, 1024, 4096]);
  assert.deepEqual(native.log.slice(1).map(entry => entry[0]), ['grpc_next', 'grpc_next']);

  // Batches split into messages; the mempool stream is timed only until it opens.
  const streams = library([batch([1], [2, 2]), batch([3]), ok()]);
  const stream = createGrpcNativeTransport(streams, 'http://127.0.0.1:9067', options());
  assert.deepEqual(await collect(stream.stream({ method: 'GetBlockRange', request: new Uint8Array() })), [[1], [2, 2], [3]]);
  assert.equal(streams.log[0][3 + 3], 1);
  const mempool = library([ok()]);
  await collect(createGrpcNativeTransport(mempool, 'http://127.0.0.1:9067', options())
    .stream({ method: 'GetMempoolStream', request: new Uint8Array() }));
  assert.equal(mempool.log[0][6], 2);
  assert.equal(mempool.log[0][4], undefined, 'no metadata');
});

test('native error codes become the SDK errors the other transports report', async () => {
  const expect = async (code, check) => {
    const transport = createGrpcNativeTransport(library([error(code)]), 'http://127.0.0.1:1', options());
    await assert.rejects(transport.unary({ method: 'GetLatestBlock', request: new Uint8Array() }), check);
  };
  await expect('STATUS_14', e => e.code === 'TRANSPORT_ERROR' && e.retryable === true);
  await expect('STATUS_5', e => e.code === 'TRANSPORT_ERROR' && isGrpcNotFound(e));
  await expect('STATUS_12', e => e.code === 'METHOD_NOT_SUPPORTED');
  await expect('STATUS_4', e => e.code === 'TIMEOUT');
  await expect('TIMEOUT', e => e.code === 'TIMEOUT' && e.retryable === true);
  await expect('RESOURCE_LIMIT', e => e.code === 'RESOURCE_LIMIT');
  await expect('PROTOCOL_MISMATCH', e => e.code === 'PROTOCOL_MISMATCH' && e.detail === undefined);
  await expect('GRPC_WEB_ENDPOINT', e => e.code === 'PROTOCOL_MISMATCH' && e.detail === 'GRPC_WEB_ENDPOINT'
    && /transportOptions\.fetch/.test(e.message));
  await expect('TRANSPORT_ERROR', e => e.code === 'TRANSPORT_ERROR' && e.retryable === false);
  // #431: the cause of a connection or HTTP failure is the error's detail; a status the
  // server sent has none, and anything outside the fixed vocabulary is dropped.
  await expect('STATUS_14', e => e.detail === undefined);
  await expect('STATUS_14:DNS_FAILED', e => e.code === 'TRANSPORT_ERROR' && e.retryable === true
    && e.detail === 'DNS_FAILED');
  await expect('STATUS_14:CONNECT_FAILED', e => e.code === 'TRANSPORT_ERROR' && e.detail === 'CONNECT_FAILED');
  await expect('STATUS_14:CONNECTION_LOST', e => e.code === 'TRANSPORT_ERROR' && e.detail === 'CONNECTION_LOST');
  await expect('STATUS_14:TLS_FAILED', e => e.code === 'TRANSPORT_ERROR' && e.detail === 'TLS_FAILED');
  await expect('TRANSPORT_ERROR:TLS_FAILED', e => e.code === 'TRANSPORT_ERROR' && e.retryable === false
    && e.detail === 'TLS_FAILED');
  await expect('STATUS_2:HTTP_STATUS', e => e.code === 'TRANSPORT_ERROR' && e.retryable === false
    && e.detail === 'HTTP_STATUS');
  await expect('STATUS_12:HTTP_STATUS', e => e.code === 'METHOD_NOT_SUPPORTED' && e.detail === 'HTTP_STATUS');
  await expect('PROTOCOL_MISMATCH:NOT_GRPC', e => e.code === 'PROTOCOL_MISMATCH' && e.detail === 'NOT_GRPC');
  await expect('STATUS_14:https://example.com', e => e.code === 'TRANSPORT_ERROR' && e.detail === undefined);
  // A unary call answers exactly one message.
  for (const replies of [[ok()], [batch([1], [2]), ok()]]) {
    const transport = createGrpcNativeTransport(library(replies), 'http://127.0.0.1:1', options());
    await assert.rejects(transport.unary({ method: 'GetLatestBlock', request: new Uint8Array() }), { code: 'PROTOCOL_MISMATCH' });
  }
});

test('a long string result decodes in chunks, not one spread call (#381)', async () => {
  // Hermes V1 throws RangeError past about 130k spread arguments; V8 past its stack.
  const transport = createGrpcNativeTransport(library([error('X'.repeat(1 << 20))]), 'http://127.0.0.1:1', options());
  await assert.rejects(transport.unary({ method: 'GetLatestBlock', request: new Uint8Array() }),
    e => typeof e.code === 'string' && !(e instanceof RangeError));
});

test('a mempool stream whose connection dies ends with a retryable error (#375)', async () => {
  // The native keepalive closes a connection whose PING goes unanswered: an open stream's
  // pending next resolves with STATUS_14 (UNAVAILABLE) instead of waiting forever.
  const native = library([batch([1]), error('STATUS_14')]);
  const stream = createGrpcNativeTransport(native, 'http://127.0.0.1:1', options())
    .stream({ method: 'GetMempoolStream', request: new Uint8Array() });
  assert.deepEqual([...(await stream.next()).value], [1]);
  await assert.rejects(stream.next(), e => e.code === 'TRANSPORT_ERROR' && e.retryable === true);
  assert.deepEqual(await stream.next(), { value: undefined, done: true });
});

test('abort and early return cancel the native call, including a pending next', async () => {
  let resolveNext;
  const native = library([new Promise(resolve => { resolveNext = resolve; })]);
  const controller = new AbortController();
  const transport = createGrpcNativeTransport(native, 'http://127.0.0.1:1', options());
  const pending = transport.unary({ method: 'GetLatestBlock', request: new Uint8Array(), signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.deepEqual(native.log.at(-1), ['grpc_cancel', 7]);
  resolveNext(error('ABORTED'));

  // Aborted before it starts: nothing opens.
  const idle = library();
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(createGrpcNativeTransport(idle, 'http://127.0.0.1:1', options())
    .unary({ method: 'GetLatestBlock', request: new Uint8Array(), signal: stopped.signal }), { code: 'ABORTED' });
  assert.equal(idle.log.length, 0);

  // A consumer that stops reading a stream cancels it once.
  const streams = library([batch([1], [2])]);
  const iterator = createGrpcNativeTransport(streams, 'http://127.0.0.1:1', options())
    .stream({ method: 'GetBlockRange', request: new Uint8Array() })[Symbol.asyncIterator]();
  assert.deepEqual([...(await iterator.next()).value], [1]);
  await iterator.return();
  assert.deepEqual((await iterator.next()).done, true);
  assert.deepEqual(streams.log.map(entry => entry[0]), ['grpc_open', 'grpc_next', 'grpc_cancel']);

  // A finished call is released by the library itself: no cancel.
  const done = library([batch([1]), ok()]);
  await createGrpcNativeTransport(done, 'http://127.0.0.1:1', options()).unary({ method: 'GetLatestBlock', request: new Uint8Array() });
  assert.ok(!done.log.some(entry => entry[0] === 'grpc_cancel'));
});

test('invalid metadata and methods are refused before anything opens', async () => {
  for (const headers of [{ 'grpc-timeout': '1S' }, { Upper: 'x' }, { 'x-bin': 'x' }, { te: 'x' }, { x: 'line\n' }]) {
    const native = library();
    await assert.rejects(createGrpcNativeTransport(native, 'http://127.0.0.1:1', options({ headers: async () => headers }))
      .unary({ method: 'GetLatestBlock', request: new Uint8Array() }), { code: 'INVALID_ARGUMENT' });
    assert.equal(native.log.length, 0);
  }
  const transport = createGrpcNativeTransport(library(), 'http://127.0.0.1:1', options());
  await assert.rejects(transport.unary({ method: 'GetBlockRange', request: new Uint8Array() }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(transport.unary({ method: 'GetLatestBlock', request: new Uint8Array(2048) }), { code: 'RESOURCE_LIMIT' });
});

// A stream nobody pulls from is cancelled once it has gone unread for STREAM_IDLE_MS, so its
// native call and HTTP/2 stream close: on legacy Hermes, which has no FinalizationRegistry
// (#303), and where it has one (Hermes V1) but collects the dropped iterator late (#343).
for (const registry of [false, true]) test(`an unread stream is cancelled after the idle cap ${registry ? 'with' : 'without'} FinalizationRegistry`, async () => {
  const { spawnSync } = await import('node:child_process');
  const script = `
    ${registry ? '' : 'delete globalThis.FinalizationRegistry;'}
    const timers = new Map();
    let nextTimer = 1;
    globalThis.setTimeout = (callback, ms) => { const id = nextTimer++; timers.set(id, { callback, ms }); return id; };
    globalThis.clearTimeout = id => timers.delete(id);
    const { createGrpcNativeTransport, STREAM_IDLE_MS } = await import(${JSON.stringify(new URL('../../dist/src/clients/grpc-native.js', import.meta.url).href)});
    const ok = bytes => { const b = new Uint8Array(6 + bytes.length); b[1] = 3; new DataView(b.buffer).setUint32(2, bytes.length, true); b.set(bytes, 6); return b; };
    const log = [];
    const native = {
      call(runtime, name) { log.push(name); return name === 'grpc_open' ? Uint8Array.of(0, 1, 7, 0, 0, 0) : Uint8Array.of(0, 0); },
      start(runtime, name) { log.push(name); return Promise.resolve(ok(Uint8Array.of(1, 0, 0, 0, 42))); },
      createRuntime() { return 1; }, destroyRuntime() {},
    };
    const transport = createGrpcNativeTransport(native, 'http://127.0.0.1:1', { timeoutMs: 1500, limits: { messageBytes: 1024, totalBytes: 4096 } });
    const pending = () => [...timers.values()].filter(timer => timer.ms === STREAM_IDLE_MS);
    // A consumer that keeps pulling is never cut off; its timer is re-armed per pull.
    const kept = transport.stream({ method: 'GetMempoolStream', request: new Uint8Array() })[Symbol.asyncIterator]();
    for (let i = 0; i < 3; i++) await kept.next();
    if (pending().length !== 1) throw Error('one idle timer per unread stream: ' + pending().length);
    await kept.return();
    if (pending().length !== 0 || log.filter(name => name === 'grpc_cancel').length !== 1) throw Error('return() disarms');
    // A dropped stream: the idle timer cancels its native call, and a late pull reports it.
    const dropped = transport.stream({ method: 'GetMempoolStream', request: new Uint8Array() })[Symbol.asyncIterator]();
    await dropped.next();
    const [timer] = pending();
    timer.callback();
    if (log.at(-1) !== 'grpc_cancel') throw Error('idle stream not cancelled: ' + log);
    let late;
    try { await dropped.next(); } catch (error) { late = error; }
    if (late?.code !== 'TIMEOUT') throw Error('late pull: ' + (late?.code ?? 'resolved'));
    // Unary calls are bounded natively and never armed.
    timers.clear();
    await createGrpcNativeTransport({ ...native, start: () => Promise.resolve(Uint8Array.of(0, 0)) }, 'http://127.0.0.1:1',
      { timeoutMs: 1500, limits: { messageBytes: 1024, totalBytes: 4096 } }).unary({ method: 'GetLatestBlock', request: new Uint8Array() }).catch(() => {});
    if (pending().length !== 0) throw Error('unary armed an idle timer');
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
