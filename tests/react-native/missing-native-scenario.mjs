// Runs inside the simulated React Native environment without the native package (no
// companion stand-in, so no globalThis.__zakuraNative, and no companion URL setup): the SDK
// reports RUNTIME_UNAVAILABLE, naming the package to add, rather than blaming the caller's
// arguments (#302). React Native 0.79's own URL, whose components throw "not implemented",
// is the global URL, as in an app without the companion package (#343).
import './hermes-environment.mjs';
import { URL, URLSearchParams } from './rn079-url.mjs';

globalThis.URL = URL;
globalThis.URLSearchParams = URLSearchParams;
const abort = AbortController.prototype.abort;
const sdk = await import('../../dist/react-native/index.js');
// Loading the SDK leaves the app's globals as they were, TextDecoder/TextEncoder aside (#343).
const leaked = [
  typeof globalThis.structuredClone !== 'undefined' && 'structuredClone',
  AbortController.prototype.abort !== abort && 'AbortController.prototype.abort',
  'reason' in AbortSignal.prototype && 'AbortSignal.prototype.reason',
  'throwIfAborted' in AbortSignal.prototype && 'AbortSignal.prototype.throwIfAborted',
].filter(Boolean);
const code = async run => {
  try { await run(); return 'resolved'; } catch (error) { return `${error.code}${/zcash\.js-native/.test(error.message) ? ' (names the package)' : ''}`; }
};
const options = { sourceId: 'test', timeoutMs: 1000, maxResponseBytes: 1024, readRetry: { attempts: 1, delayMs: 0 } };
console.log(JSON.stringify({
  defineNetwork: await code(() => sdk.defineNetwork('testnet')),
  createWalletClient: await code(() => sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'memory' } })),
  createLightClient: await code(() => sdk.createLightClient('https://lightwalletd.example:443', { network: 'testnet' })),
  createPublicClient: await code(() => sdk.createPublicClient('https://rpc.example:8232/', { network: 'testnet' })),
  grpc: await code(() => sdk.grpc('https://lightwalletd.example:443', options)),
  httpTransport: await code(() => sdk.httpTransport('https://rpc.example:8232/')),
  leaked,
}));
