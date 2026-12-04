// HTTP/2 keepalive of the Node gRPC transport (#401), the counterpart of the native
// transport's (#375, bindings/crates/native/tests/grpc_keepalive.rs): a local HTTP/2 gRPC
// server, which enforces grpc-go's default PING policy, behind a TCP proxy that can stop
// forwarding without closing, which leaves the client's connection half-open, as a laptop's
// is after sleep or a network change. The keepalive timing is shortened for every channel
// this process opens, so these tests live in their own file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http2 from 'node:http2';
import net from 'node:net';
import { createGrpcNodeTransport } from '../../dist/src/clients/grpc-node.js';
import { setGrpcNodeKeepalive } from '../../dist/src/clients/grpc-node-keepalive.js';

// Scaled from 15 s, 10 s and 5 min 10 s. The server's MIN_TIME stands for grpc-go's 5 min.
const keepalive = { intervalMs: 200, timeoutMs: 300, calmMs: 1500 };
const MIN_TIME = 1400;
const service = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const retryable = error => error.code === 'TRANSPORT_ERROR' && error.retryable === true;
const { NGHTTP2_ENHANCE_YOUR_CALM, NGHTTP2_PROTOCOL_ERROR, NGHTTP2_NO_ERROR, NGHTTP2_INTERNAL_ERROR } = http2.constants;

/**
 * A gRPC server: GetLatestBlock answers one message, 7; the mempool stream opens and then
 * stays silent; GetTreeState never answers. `handle` may take over a method instead. Each
 * connection enforces grpc-go's keepalive policy (http2_server.go handlePing): a PING
 * within MIN_TIME of the last (any PING, while no stream is open) is a strike unless the
 * server wrote since that PING, and a third strike closes the connection with GOAWAY
 * ENHANCE_YOUR_CALM "too_many_pings".
 */
async function server(t, handle) {
  const http = http2.createServer();
  const sessions = [];
  http.on('session', session => {
    const state = { pings: 0, goaway: false, active: 0, reset: false, lastPingAt: -Infinity, strikes: 0, opened: [] };
    sessions.push(state);
    session.on('error', () => { });
    session.on('ping', () => {
      state.pings++;
      const now = Date.now(), last = state.lastPingAt;
      state.lastPingAt = now;
      if (state.reset) {
        state.reset = false;
        state.strikes = 0;
        return;
      }
      if (state.active < 1 || last + MIN_TIME > now) state.strikes++;
      if (state.strikes > 2 && !state.goaway) {
        state.goaway = true;
        session.goaway(NGHTTP2_ENHANCE_YOUR_CALM, 0, Buffer.from('too_many_pings'));
        setTimeout(() => session.destroy(), 20);
      }
    });
    state.write = () => {
      state.reset = true;
    };
    state.session = session;
  });
  http.on('stream', (stream, headers) => {
    const state = sessions.find(s => s.session === stream.session);
    const method = headers[':path'].slice(service.length);
    state.active++;
    state.opened.push(method);
    stream.on('error', () => { });
    stream.on('close', () => state.active--);
    stream.on('data', () => { });
    if (handle?.(method, stream, state)) return;
    if (method === 'GetLatestBlock') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      state.write();
      stream.end(Buffer.from([0, 0, 0, 0, 1, 7]));
    } else if (method === 'GetMempoolStream') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      state.write(); // Then silent: held open.
    }
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const { session } of sessions) session.destroy();
    http.close();
  });
  return { port: http.address().port, sessions };
}

/** A TCP proxy whose `freeze` stops forwarding on every connection accepted so far, without closing any. */
async function proxy(t, port) {
  const links = [];
  const sockets = new Set();
  const listener = net.createServer(client => {
    const link = { frozen: false };
    links.push(link);
    const upstream = net.connect(port, '127.0.0.1');
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      sockets.add(from);
      from.on('error', () => { });
      from.on('data', data => {
        if (!link.frozen) to.write(data);
      });
      from.on('close', () => {
        if (!link.frozen) to.destroy();
      });
    }
  });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    listener.close();
  });
  return {
    url: `http://127.0.0.1:${listener.address().port}`,
    freeze() {
      for (const link of links) link.frozen = true;
    },
    get accepted() {
      return links.length;
    },
  };
}

async function until(condition, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await delay(10);
  }
}

function transport(url, overrides = {}) {
  // Deadlines of a minute: a call that fails sooner failed by keepalive.
  return createGrpcNodeTransport(url, { sourceId: 'keepalive', timeoutMs: 60_000, channelIdleMs: 30_000, ...overrides });
}
const latest = { method: 'GetLatestBlock', request: new Uint8Array() };
const mempool = { method: 'GetMempoolStream', request: new Uint8Array() };
const treeState = { method: 'GetTreeState', request: new Uint8Array() };

test('a silent mempool stream fails retryably when its connection stops answering, and the next call reconnects', async t => {
  setGrpcNodeKeepalive(keepalive);
  const { port, sessions } = await server(t);
  const relay = await proxy(t, port);
  const client = transport(relay.url);
  const stream = client.stream(mempool);
  const next = stream.next();
  await until(() => sessions.some(s => s.opened.includes('GetMempoolStream')));
  const start = Date.now();
  relay.freeze();
  // Before #401 the open stream, which has no deadline once it opens, waited forever.
  await assert.rejects(next, retryable);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < keepalive.calmMs + keepalive.timeoutMs + 1000, `failed after ${elapsed} ms`);
  assert.deepEqual(await stream.next(), { value: undefined, done: true });
  // The dead connection retired with its channel: the next stream opens a new one.
  const accepted = relay.accepted;
  const again = client.stream(mempool);
  const pending = again.next();
  await until(() => sessions.filter(s => s.opened.includes('GetMempoolStream')).length === 2);
  assert.equal(relay.accepted, accepted + 1);
  await again.return();
  await pending.catch(() => { });
  assert.deepEqual([...await client.unary(latest)], [7]);
});

test('a silent mempool stream on a live connection stays open within grpc-go\'s PING policy', async t => {
  setGrpcNodeKeepalive(keepalive);
  const { port, sessions } = await server(t);
  const client = transport(`http://127.0.0.1:${port}`);
  const stream = client.stream(mempool);
  let settled = false;
  const next = stream.next().finally(() => {
    settled = true;
  });
  await until(() => sessions.length === 1 && sessions[0].active === 1);
  // Many short intervals and three calm ones: the server answers every PING, which come
  // no more often than once per calm interval, so it never closes the connection.
  await delay(keepalive.calmMs * 3 + 500);
  const [state] = sessions;
  assert.equal(state.goaway, false);
  assert.equal(settled, false);
  assert.ok(state.pings >= 2 && state.pings <= 3, `${state.pings} PINGs`);
  await stream.return();
  await next.catch(() => { });
});

test('a call reusing a dead connection fails within the keepalive timeout, not its deadline', async t => {
  setGrpcNodeKeepalive(keepalive);
  const { port, sessions } = await server(t);
  const relay = await proxy(t, port);
  const client = transport(relay.url);
  assert.deepEqual([...await client.unary(latest)], [7]);
  // Unused through a keepalive interval: the call that reuses it PINGs at once.
  await delay(keepalive.intervalMs * 2);
  relay.freeze();
  const start = Date.now();
  await assert.rejects(client.unary(latest), retryable);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < keepalive.timeoutMs + 500, `failed after ${elapsed} ms`);
  // Retired: the next call opens a new connection and is answered.
  assert.deepEqual([...await client.unary(latest)], [7]);
  assert.equal(relay.accepted, 2);
  assert.equal(sessions.length, 2);
});

test('a call on a connection that dies while it waits fails within the keepalive window', async t => {
  setGrpcNodeKeepalive(keepalive);
  const { port, sessions } = await server(t);
  const relay = await proxy(t, port);
  const client = transport(relay.url);
  const pending = client.unary(treeState);
  await until(() => sessions.length === 1 && sessions[0].active === 1);
  relay.freeze();
  const start = Date.now();
  await assert.rejects(pending, retryable);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < keepalive.intervalMs + keepalive.timeoutMs + 500, `failed after ${elapsed} ms`);
});

test('a GOAWAY for too many PINGs is retryable, and the origin is PINGed at the calm interval from then on', async t => {
  setGrpcNodeKeepalive(keepalive);
  const { port, sessions } = await server(t);
  const client = transport(`http://127.0.0.1:${port}`);
  // GetTreeState never answers: a PING each interval, and the fourth gets the GOAWAY.
  await assert.rejects(client.unary(treeState), retryable);
  assert.equal(sessions[0].goaway, true);
  // The next channel PINGs at the calm interval: the same silent call outlives the policy.
  const controller = new AbortController();
  const pending = client.unary({ ...treeState, signal: controller.signal });
  await delay(keepalive.calmMs + 800);
  controller.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.equal(sessions.length, 2);
  assert.equal(sessions[1].goaway, false);
  assert.equal(sessions[1].pings, 1);
});

test('a call that any GOAWAY ends is retryable, and stream resets on a live connection keep their status', async t => {
  setGrpcNodeKeepalive(keepalive);
  let behaviour;
  const { port } = await server(t, (method, stream, state) => {
    if (method !== 'GetTreeState') return false;
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    state.write();
    behaviour(stream, state.session);
    return true;
  });
  const client = transport(`http://127.0.0.1:${port}`);
  const cases = [
    ['GOAWAY ENHANCE_YOUR_CALM', (stream, session) => session.goaway(NGHTTP2_ENHANCE_YOUR_CALM, 0, Buffer.from('x')), retryable],
    ['GOAWAY PROTOCOL_ERROR', (stream, session) => session.goaway(NGHTTP2_PROTOCOL_ERROR, 0), retryable],
    ['GOAWAY NO_ERROR, stream not processed', (stream, session) => {
      session.goaway(NGHTTP2_NO_ERROR, 0);
      setTimeout(() => session.destroy(), 50);
    }, retryable],
    // A status the server sends, and a stream reset, on a connection that stays up.
    ['RESOURCE_EXHAUSTED status', stream => {
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '8' }));
      stream.end();
    }, { code: 'RESOURCE_LIMIT', retryable: false }],
    ['RST_STREAM INTERNAL_ERROR', stream => stream.close(NGHTTP2_INTERNAL_ERROR),
      error => error.code === 'TRANSPORT_ERROR' && error.retryable === false],
  ];
  for (const [name, act, expected] of cases) {
    behaviour = act;
    await assert.rejects(client.unary(treeState), expected, name);
  }
});
