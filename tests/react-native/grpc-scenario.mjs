// Runs inside the simulated React Native environment (see simulated.check.js): the light
// client against a standard (native gRPC) server through the native library (#217).
import { readFileSync } from 'node:fs';
import { lightClientChecks, networkDefinition } from '../sdk/light-client-fixture.js';
import { verifiedPacket } from '../clients/public-transaction-reads-packet.js';
import './web-globals.mjs'; // A test fetch below returns a Response.
// After web-globals' top-level await: a static sibling import may run during it.
await import('./hermes-environment.mjs');

const check = (ok, label) => { if (!ok) throw Error(label); };
const { ZAKURA_GRPC_FIXTURE: origin, ZAKURA_GRPC_CALLS: callsFile } = process.env;
const sdk = await import('../../dist/react-native/index.js');
try {
  // Native gRPC needs no fetch: any use of the platform fetch fails the run.
  globalThis.fetch = () => { throw Error('fetch used'); };
  const { vectors } = await verifiedPacket();
  const vector = vectors.find(v => v.branch === 0x76b809bb);
  const dispatched = (method, mode) => new Promise(resolve => {
    const poll = () => readFileSync(callsFile, 'utf8').split('\n').includes(`${method}:${mode}`) ? resolve() : setTimeout(poll, 5);
    poll();
  });
  const transport = (mode = 'good', extra = {}) => sdk.grpc(origin, {
    sourceId: 'native-fixture', timeoutMs: 5000, maxResponseBytes: 4 * 1024 * 1024, readRetry: { attempts: 3, delayMs: 0 },
    headers: async () => ({ 'x-fixture-mode': mode }), ...extra,
  });
  const results = { light: await lightClientChecks(sdk, transport, vector, dispatched) };

  // A supplied fetch still selects gRPC-Web, and a native gRPC answer is named.
  let fetched = 0;
  const fetch = async () => {
    fetched++;
    return new Response(null, { status: 200, headers: { 'content-type': 'application/grpc', 'grpc-status': '0' } });
  };
  const network = await sdk.defineNetwork({ ...networkDefinition(), identity: 'synthetic-web' });
  try {
    await sdk.createLightClient({ network, transport: transport('good', { fetch }) }).getTip();
    throw Error('expected NATIVE_GRPC_ENDPOINT');
  } catch (error) {
    check(error.code === 'PROTOCOL_MISMATCH' && error.detail === 'NATIVE_GRPC_ENDPOINT' && fetched > 0, `gRPC-Web with a fetch: ${error.code} ${error.detail}`);
  }
  results.webWithFetch = fetched > 0;
  console.log(JSON.stringify(results));
} finally {
  globalThis.__zakuraNativeClose?.();
}
