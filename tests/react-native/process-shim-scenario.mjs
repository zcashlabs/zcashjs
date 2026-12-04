// Runs inside the simulated React Native environment with a `process` shim that sets
// `versions.node`, as the `process` package or node-libs-react-native install: the SDK
// must still treat the runtime as React Native, not Node (#342).
import './hermes-environment.mjs';

const realProcess = globalThis.process;
// Exactly what such a shim gives: a version string, none of Node's builtins.
globalThis.process = { versions: { node: '18.0.0' }, env: {} };
const sdk = await import('../../dist/react-native/index.js');
const results = {};
const code = async promise => {
  try { await promise; return 'resolved'; } catch (error) { return `${error.code}${error.detail ? ` ${error.detail}` : ''}`; }
};
try {
  // React Native wallets name their proving parameter files (#330); none of these calls proves.
  const wallet = await sdk.createWalletClient('http://127.0.0.1:1', {
    storage: { kind: 'memory' }, network: 'testnet', proving: sdk.nativeProving({ directory: '/nonexistent/zcash-params' }),
  });
  results.createWalletClient = 'resolved';
  try {
    results.bare = await code(wallet.accounts.list());
    const caller = new AbortController();
    results.callerSignal = await code(wallet.accounts.list({ signal: caller.signal }));
    // Node's AbortSignal, like React Native 0.88's, keeps its state on a symbol a Proxy forwards (#216).
    results.proxySignal = await code(wallet.accounts.list({ signal: new Proxy(caller.signal, {}) }));
    const stop = new AbortController();
    const pending = wallet.accounts.list({ signal: stop.signal });
    stop.abort();
    results.aborted = await code(pending);
  } finally { await wallet.close(); }
} catch (error) {
  results.createWalletClient = `${error.code}${error.detail ? ` ${error.detail}` : ''}`;
} finally {
  globalThis.process = realProcess;
  globalThis.__zakuraNativeClose?.();
}
console.log(JSON.stringify(results));
