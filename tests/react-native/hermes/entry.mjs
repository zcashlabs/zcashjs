// Runs on Hermes in zakura-hermes-host: React Native's environment, the companion
// package's URL setup, then the SDK's React Native build with the shared checks.
import './environment.mjs';
import '../../../packages/react-native/url.js';
import * as sdk from '../../../dist/react-native/index.js';
import { viewingChecks } from '../../sdk/viewing-checks.js';
import { birthdayChecks } from '../../sdk/birthday-checks.js';
import { pcztChecks } from '../../sdk/pczt-checks.js';
import { signerChecks } from '../../sdk/signer-checks.js';
import { checks } from '../../../examples/react-native/checks/index.js';
import { latencyCheck } from '../latency-check.mjs';

const directory = globalThis.__hostScratch;
(async () => {
  const results = { engine: typeof HermesInternal === 'object' ? 'hermes' : 'other', wasm: typeof WebAssembly };
  results.abortApi = typeof AbortSignal.any === 'function' ? 'react-native' : 'abort-controller';
  // Without the native package's transport: RUNTIME_UNAVAILABLE, not INVALID_ARGUMENT (#302).
  const transport = globalThis.__zakuraNative;
  delete globalThis.__zakuraNative;
  const code = promise => promise.then(() => 'resolved', error => error?.code);
  try {
    results.missingNative = [await code(sdk.defineNetwork('testnet')),
      await code(sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'memory' } }))];
  } finally {
    globalThis.__zakuraNative = transport;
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
  const wallet = await sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'memory' } });
  try {
    const caller = new AbortController();
    results.latency = {
      bare: await latencyCheck(() => wallet.accounts.list()),
      callerSignal: await latencyCheck(() => wallet.accounts.list({ signal: caller.signal })),
    };
  } finally {
    await wallet.close();
  }
  console.log(JSON.stringify(results));
  globalThis.__hostDone = true;
})().catch(error => {
  globalThis.__hostError = `${error?.code ?? ''} ${error?.message ?? error}\n${error?.stack ?? ''}`;
  globalThis.__hostDone = false;
});
