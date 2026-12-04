// Runs on Hermes in zakura-hermes-host: React Native's environment (its own URL included),
// the SDK's React Native build, then the companion package's URL setup and the shared checks.
import './environment.mjs';
import * as sdk from '../../../dist/react-native/index.js';
import { viewingChecks } from '../../sdk/viewing-checks.js';
import { birthdayChecks } from '../../sdk/birthday-checks.js';
import { pcztChecks } from '../../sdk/pczt-checks.js';
import { signerChecks } from '../../sdk/signer-checks.js';
import { checks } from '../../../examples/react-native/checks/index.js';
import { latencyCheck } from '../latency-check.mjs';
import { stalledNativeChecks } from '../stalled-native-checks.mjs';

const directory = globalThis.__hostScratch;
(async () => {
  const results = { engine: typeof HermesInternal === 'object' ? 'hermes' : 'other', wasm: typeof WebAssembly };
  results.abortApi = typeof AbortSignal.any === 'function' ? 'react-native' : 'abort-controller';
  // Loading the SDK leaves the app's globals as they were, TextDecoder/TextEncoder aside (#343).
  const before = globalThis.__beforeSdk;
  results.leaked = [
    typeof Symbol.asyncIterator !== before.asyncIterator && 'Symbol.asyncIterator',
    typeof globalThis.structuredClone !== before.structuredClone && 'structuredClone',
    AbortController.prototype.abort !== before.abort && 'AbortController.prototype.abort',
    ('reason' in AbortSignal.prototype) !== before.reason && 'AbortSignal.prototype.reason',
    typeof AbortSignal.prototype.throwIfAborted !== before.throwIfAborted && 'AbortSignal.prototype.throwIfAborted',
    typeof AbortSignal.abort !== before.abortStatic && 'AbortSignal.abort',
  ].filter(Boolean);
  results.engineGlobals = { asyncIterator: before.asyncIterator, structuredClone: before.structuredClone,
    reason: before.reason, abortStatic: before.abortStatic };
  // Without the native package's transport, and so without the companion's URL setup, on
  // React Native's own URL: RUNTIME_UNAVAILABLE, not INVALID_ARGUMENT (#302, #343).
  const transport = globalThis.__zakuraNative;
  delete globalThis.__zakuraNative;
  const code = run => Promise.resolve().then(run).then(() => 'resolved', error => error?.code ?? String(error));
  const options = { sourceId: 'test', timeoutMs: 1000, maxResponseBytes: 1024, readRetry: { attempts: 1, delayMs: 0 } };
  try {
    results.missingNative = [
      await code(() => sdk.defineNetwork('testnet')),
      await code(() => sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'memory' } })),
      await code(() => sdk.createLightClient('https://lightwalletd.example:443', { network: 'testnet' })),
      await code(() => sdk.createPublicClient('https://rpc.example:8232/', { network: 'testnet' })),
      await code(() => sdk.grpc('https://lightwalletd.example:443', options)),
      await code(() => sdk.httpTransport('https://rpc.example:8232/')),
    ];
  } finally {
    globalThis.__zakuraNative = transport;
  }
  // A fake view whose offset or length is not a whole, finite, in-bounds number is
  // refused before anything is read (#350): a NaN once passed every bounds check.
  const view = (byteOffset, byteLength) => ({ buffer: new ArrayBuffer(8), byteOffset, byteLength });
  results.fakeViews = [[NaN, 1], [0, NaN], [Infinity, 0], [0, Infinity], [0.5, 1], [-1, 1], [4, 5], [0, '8'], [2, 6]]
    .map(([offset, length]) => {
      try { return transport.call(0, 'identity', view(offset, length)) instanceof Uint8Array ? 'called' : 'other'; }
      catch (error) { return error?.message ?? String(error); }
    });
  // The app's native package loads its URL setup (packages/react-native/url.js).
  await import('../../../packages/react-native/url.js');
  // Test only: the shared checks pre-abort with AbortSignal.abort(), which React Native's
  // abort-controller polyfill (0.86 and older) lacks.
  if (typeof AbortSignal.abort !== 'function') {
    AbortSignal.abort = () => { const controller = new AbortController(); controller.abort(); return controller.signal; };
  }
  results.viewing = await viewingChecks(sdk);
  results.birthday = await birthdayChecks(sdk);
  results.pczt = await pcztChecks(sdk);
  results.signer = await signerChecks(sdk);
  const lines = [];
  await checks(sdk, directory, line => lines.push(line));
  results.example = lines;
  results.abortAnyCalls = globalThis.__abortAnyCalls;
  // A `process` shim with versions.node (React Native 0.87+ lane, environment.mjs) must not
  // make the SDK treat React Native as Node (#342): every check above ran with it.
  results.processShim = typeof process === 'object' ? process.versions.node : null;
  // Latency per call stays flat over many wallet calls, each composed with the wallet's
  // lifetime signal (and a long-lived caller signal), with no forced GC (#341).
  // React Native wallets name their proving parameter files (#330); none of these calls proves.
  const wallet = await sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'memory' },
    proving: sdk.nativeProving({ directory: '/nonexistent/zcash-params' }) });
  try {
    const caller = new AbortController();
    results.latency = {
      bare: await latencyCheck(() => wallet.accounts.list()),
      callerSignal: await latencyCheck(() => wallet.accounts.list({ signal: caller.signal })),
    };
  } finally {
    await wallet.close();
  }
  // A native call that never settles does not wedge the wallet, and native faults are the
  // engine's, not the caller's input or the wallet's storage (#381).
  results.stalledNative = await stalledNativeChecks(sdk);
  console.log(JSON.stringify(results));
  globalThis.__hostDone = true;
})().catch(error => {
  globalThis.__hostError = `${error?.code ?? ''} ${error?.message ?? error}\n${error?.stack ?? ''}`;
  globalThis.__hostDone = false;
});
