// Runs inside the simulated React Native environment with a JSI transport that misbehaves:
// its call throws (a native crash surfacing as an exception), or answers with bytes the SDK
// cannot decode (a JS/native version skew). The SDK's own preset is not the caller's mistake,
// so these are RUNTIME_UNAVAILABLE and PROTOCOL_MISMATCH, not INVALID_ARGUMENT (#343). A
// string verdict from the native side, and input the SDK itself refuses, stay INVALID_ARGUMENT.
import './hermes-environment.mjs';

let mode = 'throw';
const utf8 = text => Uint8Array.from(text, char => char.charCodeAt(0));
// The result framing of the native call transport: status, then one tagged value.
const stringResult = (status, text) => {
  const bytes = utf8(text), out = new Uint8Array(6 + bytes.length);
  out[0] = status; out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const results = {
  throw: () => { throw new Error('native failure'); },
  'throw-type-error': () => { throw new TypeError('native failure'); },
  garbage: () => 'not bytes',
  empty: () => new Uint8Array(0),
  'unknown-status': () => Uint8Array.of(9, 0),
  'unknown-value': () => Uint8Array.of(0, 9),
  panic: () => stringResult(2, 'RUNTIME_PANIC'),
  'missing-function': () => stringResult(2, 'METHOD_NOT_SUPPORTED'),
  verdict: () => stringResult(1, 'INVALID_NETWORK_PARAMETERS'),
};
globalThis.__zakuraNative = Object.freeze({
  call: () => results[mode](),
  start: () => Promise.reject(new Error('native failure')),
  createRuntime: () => 1,
  destroyRuntime() {},
});
const sdk = await import('../../dist/react-native/index.js');
const code = async run => {
  try { await run(); return 'resolved'; } catch (error) { return error?.code ?? `non-SDK ${error}`; }
};
// React Native wallets name their parameter files (#330); these are never loaded here.
const wallet = { network: 'testnet', storage: { kind: 'memory' }, proving: sdk.nativeProving({ directory: '/nonexistent/zcash-params' }) };
const out = {};
for (mode of Object.keys(results)) {
  out[mode] = [
    await code(() => sdk.defineNetwork('testnet')),
    await code(() => sdk.createWalletClient('http://127.0.0.1:1', wallet)),
  ];
}
// Caller mistakes are still the caller's, whatever the native module does.
out.callerMistakes = [
  await code(() => sdk.defineNetwork('not-a-network')),
  await code(() => sdk.defineNetwork({ identity: 'x', genesisHash: '00', parameters: new Uint8Array(1), parametersFormat: 'zcash-js-network/1' })),
  await code(() => sdk.createWalletClient('not a url', wallet)),
];
console.log(JSON.stringify(out));
