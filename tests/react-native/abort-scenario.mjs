// Runs inside the simulated React Native environment with React Native 0.88's own
// abort-api (rn-abort-api.mjs) as AbortController/AbortSignal (see simulated.check.js).
// Its AbortSignal.any holds dependents strongly: every wallet call composes with the
// wallet's lifetime signal, so the SDK must not use it (#301).
import './hermes-environment.mjs';
import { installRnAbortApi } from './rn-abort-api.mjs';
import { latencyCheck } from './latency-check.mjs';

installRnAbortApi(process.env.ZAKURA_RN_ABORT_API);
const check = (ok, label) => { if (!ok) throw Error(label); };
check(typeof AbortSignal.any === 'function' && typeof AbortSignal.prototype.throwIfAborted === 'function', 'React Native abort-api installed');
const sdk = await import('../../dist/react-native/index.js');
const results = {};
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    globalThis.gc();
  }
  return process.memoryUsage().heapUsed;
};
try {
  const wallet = await sdk.createWalletClient('http://127.0.0.1:1', {
    storage: { kind: 'memory' }, network: 'testnet', proving: sdk.nativeProving({ directory: '/nonexistent/zcash-params' }),
  });
  try {
    // A long-lived caller signal, and React Native 0.88's signals (plain JS, state on a
    // symbol) wrapped in a Proxy, are admitted (#216).
    const caller = new AbortController();
    check((await wallet.accounts.list({ signal: new Proxy(caller.signal, {}) })).length === 0, 'Proxy signal admitted');
    // Latency per call stays flat as calls accumulate on the wallet's and a long-lived
    // caller's signal, with no forced GC (#341).
    results.latency = await latencyCheck(() => wallet.accounts.list({ signal: caller.signal }));
    const calls = 3000;
    const perCall = {};
    for (const [label, args] of [['bare', undefined], ['callerSignal', { signal: caller.signal }]]) {
      for (let i = 0; i < 200; i++) await wallet.accounts.list(args);
      const before = await settle();
      for (let i = 0; i < calls; i++) await wallet.accounts.list(args);
      perCall[label] = (await settle() - before) / calls;
    }
    // React Native 0.88's own any retains ~2 KB per call; the SDK's WeakRef path ~0.02 KB.
    results.retainedBytesPerCall = perCall;
    results.bounded = Object.values(perCall).every(bytes => bytes < 512);
    // Cancellation still flows through React Native's signals.
    const stop = new AbortController();
    const pending = wallet.accounts.list({ signal: stop.signal });
    stop.abort();
    try { await pending; results.aborted = false; } catch (error) { results.aborted = error.code === 'ABORTED'; }
  } finally { await wallet.close(); }
  console.log(JSON.stringify(results));
} finally {
  globalThis.__zakuraNativeClose?.();
}
