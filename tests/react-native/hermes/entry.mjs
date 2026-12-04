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
  // A fake view whose offset or length is not a whole, finite, in-bounds number is
  // refused before anything is read (#350): a NaN once passed every bounds check.
  const view = (byteOffset, byteLength) => ({ buffer: new ArrayBuffer(8), byteOffset, byteLength });
  results.fakeViews = [[NaN, 1], [0, NaN], [Infinity, 0], [0, Infinity], [0.5, 1], [-1, 1], [4, 5], [0, '8'], [2, 6]]
    .map(([offset, length]) => {
      try { return transport.call(0, 'identity', view(offset, length)) instanceof Uint8Array ? 'called' : 'other'; }
      catch (error) { return error?.message ?? String(error); }
    });
  results.viewing = await viewingChecks(sdk);
  results.birthday = await birthdayChecks(sdk);
  results.pczt = await pcztChecks(sdk);
  results.signer = await signerChecks(sdk);
  const lines = [];
  await checks(sdk, directory, line => lines.push(line));
  results.example = lines;
  results.abortAnyCalls = globalThis.__abortAnyCalls;
  console.log(JSON.stringify(results));
  globalThis.__hostDone = true;
})().catch(error => {
  globalThis.__hostError = `${error?.code ?? ''} ${error?.message ?? error}\n${error?.stack ?? ''}`;
  globalThis.__hostDone = false;
});
