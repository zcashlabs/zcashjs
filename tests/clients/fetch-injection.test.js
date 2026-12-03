import assert from 'node:assert/strict';
import test from 'node:test';
import { media, good } from './grpc-web-fixtures.js';

const http = await import('../../dist/src/http.js');
const grpcWeb = await import('../../dist/src/clients/grpc-web.js');
const grpc = await import('../../dist/src/grpc.js');

// A fetch whose responses expose only arrayBuffer(), like React Native's default fetch.
function bufferedFetch(text, headers = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init });
    const id = typeof text === 'function' ? JSON.parse(init.body).id : undefined;
    const bytes = new TextEncoder().encode(typeof text === 'function' ? text(id) : text);
    return {
      ok: true, status: 200, body: undefined,
      headers: new Headers({ 'content-length': String(bytes.length), ...headers }),
      arrayBuffer: async () => bytes.buffer,
    };
  };
  return { fetcher, calls };
}
const rpcOptions = extra => ({ sourceId: 'synthetic', timeoutMs: 1000, readRetry: { attempts: 1, delayMs: 0 }, maxResponseBytes: 4096, ...extra });

test('HTTP JSON-RPC uses an injected fetch and reads non-streaming bodies', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('global fetch must not be used'); });
  const { fetcher, calls } = bufferedFetch(id => JSON.stringify({ jsonrpc: '2.0', id, result: 'X' }).replace('"X"', '{"blocks":12}'));
  const transport = http.httpTransport('https://rpc.invalid/', rpcOptions({ fetch: fetcher }));
  const result = await http.readRpc(transport, 'getblockchaininfo', []);
  assert.equal(result.blocks.text, '12');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal);
});

test('HTTP JSON-RPC enforces maxResponseBytes on buffered bodies', async () => {
  const big = JSON.stringify({ jsonrpc: '2.0', id: '0', result: 'x'.repeat(5000) });
  const fetcher = async () => ({ ok: true, status: 200, body: undefined, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode(big).buffer });
  const transport = http.httpTransport('https://rpc.invalid/', rpcOptions({ fetch: fetcher }));
  await assert.rejects(http.readRpc(transport, 'getblockchaininfo', []), { code: 'RESOURCE_LIMIT' });
});

test('HTTP transport rejects a non-function fetch option', () => {
  assert.throws(() => http.httpTransport('https://rpc.invalid/', rpcOptions({ fetch: 'nope' })), { code: 'INVALID_ARGUMENT' });
});

test('gRPC-Web unary works over a non-streaming injected fetch', async () => {
  const { fetcher, calls } = bufferedFetch(good(), { 'content-type': media });
  const transport = grpcWeb.createGrpcWebByteTransport('https://light.invalid', { timeoutMs: 1000, fetch: fetcher });
  assert.deepEqual([...await transport.unary({ method: 'GetLatestBlock', request: new Uint8Array([8, 1]) })], [8, 1]);
  assert.equal(calls[0].init.credentials, 'omit');
});

test('gRPC-Web streams fail early without a streaming body', async () => {
  const { fetcher } = bufferedFetch(good(), { 'content-type': media });
  const transport = grpcWeb.createGrpcWebByteTransport('https://light.invalid', { timeoutMs: 1000, fetch: fetcher });
  const iterator = transport.stream({ method: 'GetBlockRange', request: new Uint8Array() });
  await assert.rejects(iterator.next(), { code: 'RUNTIME_UNAVAILABLE' });
});

test('public gRPC options accept fetch and select gRPC-Web even on Node', async () => {
  const { fetcher, calls } = bufferedFetch(good(), { 'content-type': media });
  const transport = grpc.grpc('https://light.invalid', rpcOptions({ fetch: fetcher }));
  const adapter = grpc.grpcAdapter(transport);
  assert.deepEqual([...await adapter.unary({ method: 'GetLatestBlock', request: new Uint8Array([8, 1]) })], [8, 1]);
  assert.match(calls[0].url, /GetLatestBlock$/);
  assert.throws(() => grpc.grpc('https://light.invalid', rpcOptions({ fetch: 1 })), { code: 'INVALID_ARGUMENT' });
});

test('the light endpoint shorthand accepts and uses transportOptions.fetch (#104)', async () => {
  const { createLightClient } = await import('../../dist/src/index.js');
  const calls = [];
  const fetcher = async url => { calls.push(String(url)); throw new TypeError('offline fixture'); };
  const light = await createLightClient('https://lightwallet.invalid:443', { network: 'testnet',
    transportOptions: { fetch: fetcher } });
  await assert.rejects(light.getTip());
  assert.ok(calls.length > 0 && calls.every(url => url.startsWith('https://lightwallet.invalid')), 'requests go through the injected fetch');
});

// #116: buffered (non-streaming) bodies.
test('gRPC-Web unary reads a large buffered response that the limits allow (#116)', async () => {
  const { base64, frame, trailer } = await import('./grpc-web-fixtures.js');
  const message = new Uint8Array(900 * 1024).map((_, i) => i & 0xff); // ~1.2 MB as base64, over the 1 MB chunk cap
  const text = base64(frame(message)) + base64(trailer('grpc-status: 0'));
  const { fetcher } = bufferedFetch(text, { 'content-type': media });
  const transport = grpcWeb.createGrpcWebByteTransport('https://light.invalid', { timeoutMs: 5000, fetch: fetcher });
  assert.deepEqual(await transport.unary({ method: 'GetTransaction', request: new Uint8Array([1]) }), message);
});

test('gRPC-Web refuses a declared oversized buffered body before reading it (#116)', async () => {
  let read = false;
  const fetcher = async () => ({ ok: true, status: 200, body: undefined,
    headers: new Headers({ 'content-type': media, 'content-length': String(200 * 1024 * 1024) }),
    arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } });
  const transport = grpcWeb.createGrpcWebByteTransport('https://light.invalid', { timeoutMs: 1000, fetch: fetcher });
  await assert.rejects(transport.unary({ method: 'GetLatestBlock', request: new Uint8Array([1]) }), { code: 'RESOURCE_LIMIT' });
  assert.equal(read, false, 'the body was never buffered');
});

// React Native's default fetch ignores redirect: 'error' and follows redirects natively;
// the response's redirected flag or final URL gives it away (#303).
test('a followed redirect is refused where the fetch reports it', async () => {
  const redirect = /redirect/;
  const rpc = id => JSON.stringify({ jsonrpc: '2.0', id, result: 'X' }).replace('"X"', '{"blocks":12}');
  const following = (text, headers, extra) => {
    const { fetcher } = bufferedFetch(text, headers);
    return async (url, init) => ({ ...await fetcher(url, init), ...extra(String(url)) });
  };
  for (const extra of [() => ({ url: 'https://elsewhere.invalid/' }), url => ({ url, redirected: true })]) {
    const rpcTransport = http.httpTransport('https://rpc.invalid/', rpcOptions({ fetch: following(rpc, {}, extra) }));
    await assert.rejects(http.readRpc(rpcTransport, 'getblockchaininfo', []), error => error.code === 'TRANSPORT_ERROR' && redirect.test(error.message));
    const web = grpcWeb.createGrpcWebByteTransport('https://light.invalid', { timeoutMs: 1000, fetch: following(good(), { 'content-type': media }, extra) });
    await assert.rejects(web.unary({ method: 'GetLatestBlock', request: new Uint8Array([8, 1]) }), error => error.code === 'TRANSPORT_ERROR' && redirect.test(error.message));
  }
  // The requested URL itself (as a fetch reports it, without a fragment) is no redirect.
  const same = http.httpTransport('https://rpc.invalid', rpcOptions({ fetch: following(rpc, {}, url => ({ url, redirected: false })) }));
  assert.equal((await http.readRpc(same, 'getblockchaininfo', [])).blocks.text, '12');
  const web = grpcWeb.createGrpcWebByteTransport('https://light.invalid', { timeoutMs: 1000, fetch: following(good(), { 'content-type': media }, url => ({ url })) });
  assert.deepEqual([...await web.unary({ method: 'GetLatestBlock', request: new Uint8Array([8, 1]) })], [8, 1]);
});
