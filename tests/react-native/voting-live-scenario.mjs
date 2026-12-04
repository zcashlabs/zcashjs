// The live voting flow (tests/voting/live-flow.mjs) in the simulated React Native
// environment (see tests/voting/live.check.js): the wallet and voting in the voting build of
// the native engine, without WebAssembly, and a fetch shaped like React Native's (the whole
// body at once, no streams, no `redirected`).
import './hermes-environment.mjs';
import https from 'node:https';
import { join } from 'node:path';
import { liveInputs, runLiveFlow } from '../voting/live-flow.mjs';

// A minimal fetch over node:https returning what React Native's does. node:http is loaded
// only for a plain http:// URL: once it is loaded here, Node's own HTTP client (undici, which
// needs the WebAssembly this environment removes) comes into use and fails.
async function reactNativeFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : (await import('node:http')).default;
  return new Promise((resolve, reject) => {
    const request = transport.request(target, {
      method, headers: Array.isArray(headers) ? Object.fromEntries(headers) : headers, signal,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        const entries = Object.entries(response.headers).map(([name, value]) => [name, String(value)]);
        resolve({
          ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, url,
          headers: Object.assign(new Map(entries), { get: name => response.headers[name.toLowerCase()] ?? null }),
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
        });
      });
    });
    request.on('error', reject);
    request.end(body ? Buffer.from(body) : undefined);
  });
}

// React Native's global fetch is this shape too (Node's needs WebAssembly, which is gone here).
globalThis.fetch = reactNativeFetch;
const [stateDir, accountIndex] = process.argv.slice(2);
const sdk = await import('../../dist/react-native/index.js');
const { createVoting } = await import('../../packages/voting/index.js');
const inputs = liveInputs();
try {
  const results = await runLiveFlow({
    sdk, createVoting, inputs, platform: 'react-native', accountIndex: Number(accountIndex), stateDir, fetchImpl: reactNativeFetch,
    open: name => sdk.createWalletClient(inputs.endpoint, {
      network: inputs.network, storage: { kind: 'native-filesystem', path: join(stateDir, name) },
      proving: sdk.nativeProving({ directory: join(stateDir, 'zcash-params') }),
    }),
  });
  console.log(JSON.stringify(results));
} finally { globalThis.__zakuraNativeClose?.(); }
