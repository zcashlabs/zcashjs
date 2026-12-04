// Runs inside the simulated React Native environment with a stand-in native transport
// that records calls: a wallet without `proving` is refused before any native work (#330).
import './hermes-environment.mjs';

let calls = 0;
const refuse = () => { calls += 1; throw new Error('native call'); };
globalThis.__zakuraNative = { call: refuse, start: async () => refuse(), createRuntime: refuse, destroyRuntime: refuse };
const sdk = await import('../../dist/react-native/index.js');
const outcome = async promise => {
  try { await promise; return 'resolved'; } catch (error) {
    return { code: error.code, detail: error.detail, namesNativeProving: /nativeProving\(/.test(error.message) };
  }
};
const storage = { kind: 'native-filesystem', path: '/nonexistent/zcash-rn-wallet' };
const results = {
  endpoint: await outcome(sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage })),
  options: await outcome(sdk.createWalletClient({ network: 'testnet', storage })),
};
results.nativeCalls = calls;
// With proving named, the same wallet goes on to the native engine.
const proving = sdk.nativeProving({ directory: '/nonexistent/zcash-params' });
const configured = await outcome(sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'memory' }, proving }));
results.configuredReachesNative = calls > 0 && configured.detail !== 'PROVING_REQUIRED';
console.log(JSON.stringify(results));
