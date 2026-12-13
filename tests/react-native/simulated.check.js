// React Native (Hermes) platform simulation: dist/react-native/index.js running with
// no WebAssembly, workers or WebCrypto, against the actual native library.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Server, ServerCredentials } from '@grpc/grpc-js';
import { fixtureResponses, methods } from '../sdk/light-client-fixture.js';
import { verifiedPacket } from '../clients/public-transaction-reads-packet.js';

const root = resolve(import.meta.dirname, '../..');
const { buildMobileHost } = await import('../../scripts/build-native-wallet.js');
const { rnAbortApi } = await import('./rn-abort-api.mjs');
const { expectedStalledNative } = await import('./stalled-native-checks.mjs');

test('the React Native build runs the shared checks and native wallets without WebAssembly', { timeout: 1800000 }, () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  // The host build of the same native front-end React Native links (cached per bindings/ tree).
  const mobile = buildMobileHost();
  const bridge = join(mobile, 'host/zcashjs-native-bridge');
  const output = execFileSync(process.execPath, ['--import', './register.mjs', 'scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: bridge, ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs') },
  });
  const results = JSON.parse(output.trim().split('\n').at(-1));
  assert.deepEqual(results.viewing, { operations: 7, independentAuthorities: 3, cancelled: 2, unknownReceivers: true });
  assert.ok(results.birthday && results.pczt && results.signer);
  assert.deepEqual(results.durable, { reopenedAccounts: 1 });
  assert.deepEqual(results.provingRequired, { endpoint: true, options: true }, 'refused up front without proving (#330)');
  assert.deepEqual(results.unsafeDirectory, { code: 'STORAGE_ERROR', detail: 'STORAGE_DIRECTORY_UNSAFE' });
  assert.deepEqual(results.missingParent, ['INVALID_ARGUMENT', 'INVALID_ARGUMENT'], 'a missing parent is the caller\'s path (#432)');
  assert.equal(results.restoreSigner, true, 'mnemonic signer restoration on the native engine (#110)');
  // Every example check ran and passed, with Node's timers measuring the JS thread (#453).
  assert.deepEqual(results.example, [
    'Viewing keys and addresses: ok', 'Proving parameter options: ok', 'Memory wallet: ok',
    'Encrypted durable wallet and reopen: ok', 'NU8 network document (version 3): ok',
    'Testnet preset NU8 at 4726000: ok', 'NU8 wallet create/open and network binding: ok',
    'Bonsai without a server: ok', 'Proving files verified off the JS thread: ok']);
  assert.deepEqual(results.queue, { admitted: 64, overflow: 'RESOURCE_LIMIT' }, 'default maxQueuedJobs (#343)');
});

test('storage, signer and proving-file calls never block the JavaScript thread (#281)', { timeout: 1800000 }, () => {
  assert.ok(existsSync(join(root, 'dist/src/runtime/native-glue.mjs')), 'run npm run build first');
  const mobile = buildMobileHost();
  // A call that blocked the JS thread would deadlock the scenario: fail on the timeout.
  const output = execFileSync(process.execPath, ['--import', './register.mjs', 'owner-thread-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs') },
  });
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), { owner: true, files: true });
});

test('JavaScript from another native revision, and a newer wallet schema, are refused (#336, #424)', { timeout: 1800000 }, () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const mobile = buildMobileHost();
  const output = execFileSync(process.execPath, ['--no-warnings', '--import', './register.mjs', 'upgrade-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs') },
  });
  const newer = { code: 'MIGRATION_REQUIRED', unchanged: true };
  const mismatch = { code: 'PROTOCOL_MISMATCH', detail: 'NATIVE_REVISION_MISMATCH' };
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), {
    stateless: [mismatch, mismatch],
    otherRevision: mismatch,
    fresh: 'opened',
    newer: { migration: newer, table: newer },
    reopened: 'opened',
  });
});

// With React Native 0.79's own partial URL (the companion package installs the full one):
// endpoint factories check for the native package before validating the URL (#343).
test('without the native package the React Native build reports RUNTIME_UNAVAILABLE (#302, #343)', () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const output = execFileSync(process.execPath, ['--import', './web-globals.mjs', 'missing-native-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000,
  });
  const unavailable = 'RUNTIME_UNAVAILABLE (names the package)';
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), {
    defineNetwork: unavailable, createWalletClient: unavailable, createLightClient: unavailable,
    createPublicClient: unavailable, grpc: unavailable, httpTransport: unavailable, leaked: [],
  });
});

test('a faulty native module is not reported as the caller\'s mistake (#343)', () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const output = execFileSync(process.execPath, ['--import', './web-globals.mjs', 'faulty-native-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000,
  });
  const both = code => [code, code];
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), {
    throw: both('RUNTIME_UNAVAILABLE'),
    'throw-type-error': both('RUNTIME_UNAVAILABLE'),
    garbage: both('PROTOCOL_MISMATCH'),
    empty: both('PROTOCOL_MISMATCH'),
    'unknown-status': both('PROTOCOL_MISMATCH'),
    'unknown-value': both('PROTOCOL_MISMATCH'),
    panic: both('RUNTIME_UNAVAILABLE'),
    'missing-function': both('PROTOCOL_MISMATCH'),
    verdict: both('INVALID_ARGUMENT'),
    callerMistakes: ['INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT'],
  });
});

test('a stalled native call does not wedge the wallet; native faults are the engine\'s (#381)', { timeout: 300000 }, () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const mobile = buildMobileHost();
  const output = execFileSync(process.execPath, ['--import', './register.mjs', 'stalled-native-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 240000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs') },
  });
  const { abortMs, closeMs, ...results } = JSON.parse(output.trim().split('\n').at(-1));
  console.log(`stalled native: abort settled in ${abortMs} ms, close in ${closeMs} ms`);
  assert.deepEqual(results, expectedStalledNative);
});

test('wallet calls stay bounded under React Native 0.88\'s own AbortSignal.any (#301)', { timeout: 1800000 }, () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const mobile = buildMobileHost();
  const output = execFileSync(process.execPath, ['--expose-gc', '--import', './register.mjs', 'abort-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs'), ZAKURA_RN_ABORT_API: rnAbortApi() },
  });
  const results = JSON.parse(output.trim().split('\n').at(-1));
  assert.equal(results.bounded, true, `retained bytes per call: ${JSON.stringify(results.retainedBytesPerCall)}`);
  assert.equal(results.latency.flat, true, `ms per call as calls accumulate (#341): ${JSON.stringify(results.latency)}`);
  assert.equal(results.aborted, true);
});

test('a `process` shim with versions.node does not make React Native look like Node (#342)', { timeout: 1800000 }, () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const mobile = buildMobileHost();
  const output = execFileSync(process.execPath, ['--import', './register.mjs', 'process-shim-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 300000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs') },
  });
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), {
    createWalletClient: 'resolved', bare: 'resolved', callerSignal: 'resolved', proxySignal: 'resolved', aborted: 'ABORTED',
  });
});

test('the React Native light client reaches a standard gRPC server through the native library (#217)', { timeout: 1800000 }, async t => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const mobile = buildMobileHost();
  // A native gRPC (HTTP/2, application/grpc) server, as lightwalletd is: gRPC-Web cannot reach it.
  const { vectors } = await verifiedPacket();
  const fixture = fixtureResponses(vectors.find(v => v.branch === 0x76b809bb));
  const scratch = mkdtempSync(join(tmpdir(), 'zcash-rn-grpc-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const callsFile = join(scratch, 'calls');
  writeFileSync(callsFile, '');
  const server = new Server(), service = {}, handlers = {}, closed = new Set();
  const streaming = new Set(['GetBlockRange', 'GetSubtreeRoots', 'GetTaddressTransactions', 'GetMempoolStream']);
  const stalled = { 'read-stall': 'GetLatestBlock', 'stream-stall': 'GetBlockRange', 'send-stall': 'SendTransaction' };
  for (const method of methods) {
    service[method] = { path: '/cash.z.wallet.sdk.rpc.CompactTxStreamer/' + method, requestStream: false,
      responseStream: streaming.has(method), requestSerialize: Buffer.from, requestDeserialize: Buffer.from,
      responseSerialize: Buffer.from, responseDeserialize: Buffer.from };
    handlers[method] = (call, callback) => {
      const mode = call.metadata.get('x-fixture-mode')[0] ?? 'good';
      const handshake = method === 'GetBlockRange' && call.request.toString('hex') === '0a02080112020801';
      const key = `${method}:${mode}${handshake ? ':handshake' : ''}`;
      appendFileSync(callsFile, key + '\n');
      if (stalled[mode] === method && !handshake) return void call.on('cancelled', () => closed.add(key));
      const response = fixture.response(method, call.request);
      if (callback) callback(null, response); else { call.write(response); call.end(); }
    };
  }
  server.addService(service, handlers);
  t.after(() => server.forceShutdown());
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(),
    (error, port) => error ? reject(error) : resolve(port)));
  // Asynchronous, so this process keeps serving while the scenario runs.
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', './register.mjs', 'grpc-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', timeout: 300000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs'),
      ZAKURA_GRPC_FIXTURE: `http://127.0.0.1:${port}`, ZAKURA_GRPC_CALLS: callsFile },
  });
  const results = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.deepEqual(results, { light: { methods: 11, cancelled: 2, broadcastUnknown: 1 }, webWithFetch: true });
  // Cancelled native calls reset their streams on the server.
  const deadline = Date.now() + 3000;
  while (closed.size < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual([...closed].sort(), ['GetBlockRange:stream-stall', 'GetLatestBlock:read-stall', 'SendTransaction:send-stall']);
});
