// Runs inside the simulated React Native environment without the native package (no
// companion stand-in, so no globalThis.__zakuraNative): the SDK reports RUNTIME_UNAVAILABLE,
// naming the package to add, rather than blaming the caller's arguments (#302).
import './hermes-environment.mjs';

const sdk = await import('../../dist/react-native/index.js');
const code = async promise => {
  try { await promise; return 'resolved'; } catch (error) { return `${error.code}${/zcash\.js-native/.test(error.message) ? ' (names the package)' : ''}`; }
};
console.log(JSON.stringify({
  defineNetwork: await code(sdk.defineNetwork('testnet')),
  createWalletClient: await code(sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'memory' } })),
}));
