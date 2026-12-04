// A fault-injecting native transport around a working one (#381), on Hermes (hermes/entry.mjs)
// and in the simulated React Native run (stalled-native-scenario.mjs):
// - native faults during network setup and wallet open are the engine's (RUNTIME_UNAVAILABLE,
//   PROTOCOL_MISMATCH), never the caller's input or the wallet's storage;
// - a wallet call whose native start() never settles: its abort rejects within the grace,
//   close() settles within its deadline, and a new wallet then works.
const garbage = Uint8Array.of(9, 0); // an unknown result status
const never = new Promise(() => { });

export async function stalledNativeChecks(sdk) {
  const native = globalThis.__zakuraNative;
  let fault = 'none';
  const failure = () => new Error('native failure');
  globalThis.__zakuraNative = Object.freeze({
    call(runtime, name, args) {
      if (fault === 'call-throw') throw failure();
      if (fault === 'call-garbage') return 'not bytes';
      return native.call(runtime, name, args);
    },
    // Owner-thread calls only (runtime 0 also runs native gRPC and file reads).
    start(runtime, name, args) {
      if (runtime !== 0) {
        if (fault === 'stall') return never;
        if (fault === 'start-reject') return Promise.reject(failure());
        if (fault === 'start-throw') throw failure();
        if (fault === 'start-garbage') return Promise.resolve(garbage);
      }
      return native.start(runtime, name, args);
    },
    createRuntime: () => native.createRuntime(),
    destroyRuntime: id => native.destroyRuntime(id),
  });
  const code = async run => {
    try { await run(); return 'resolved'; } catch (error) { return error?.code ?? `non-SDK ${error}`; }
  };
  // Required on React Native (#330); never loaded here. Made before any fault is injected.
  const proving = sdk.nativeProving({ directory: '/nonexistent/zcash-params' });
  const open = (signal) => sdk.createWalletClient('http://127.0.0.1:1',
    { network: 'testnet', storage: { kind: 'memory' }, proving, ...(signal ? { signal } : {}) });
  const results = {};
  try {
    // A healthy wallet first: the stateless calls now go through this transport too.
    await (await open()).close();
    results.faults = {};
    for (fault of ['call-throw', 'call-garbage']) {
      results.faults[fault] = [await code(() => sdk.defineNetwork('testnet')), await code(() => open())];
    }
    for (fault of ['start-reject', 'start-throw', 'start-garbage']) results.faults[fault] = await code(() => open());

    // An open whose native call stalls, aborted by its caller.
    fault = 'stall';
    const opening = new AbortController();
    setTimeout(() => opening.abort(), 100);
    try {
      await open(opening.signal);
      results.openAbort = 'resolved';
    } catch (error) {
      results.openAbort = { code: error.code, message: error.message };
    }

    // A wallet call stalls on the owner thread after open.
    fault = 'none';
    const wallet = await open();
    fault = 'stall';
    const controller = new AbortController();
    const pending = wallet.accounts.list({ signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 200));
    let aborted = Date.now();
    controller.abort();
    results.abort = await code(() => pending);
    aborted = Date.now() - aborted;
    results.abortSettledWithin100ms = aborted < 100;
    results.abortMs = aborted;
    let closing = Date.now();
    results.close = await code(() => wallet.close());
    closing = Date.now() - closing;
    // The close deadline is 30 s (src/wallet.ts).
    results.closeSettledWithinDeadline = closing < 32000;
    results.closeMs = closing;

    // The stalled runtime was stopped: a new wallet gets a fresh one.
    fault = 'none';
    const fresh = await open();
    try {
      results.after = (await fresh.accounts.list()).length === 0 ? 'resolved' : 'accounts';
    } finally {
      await fresh.close();
    }
  } finally {
    globalThis.__zakuraNative = native;
  }
  return results;
}

/** What stalledNativeChecks reports when every fix holds. */
export const expectedStalledNative = {
  faults: {
    'call-throw': ['RUNTIME_UNAVAILABLE', 'RUNTIME_UNAVAILABLE'],
    'call-garbage': ['PROTOCOL_MISMATCH', 'PROTOCOL_MISMATCH'],
    'start-reject': 'RUNTIME_UNAVAILABLE',
    'start-throw': 'RUNTIME_UNAVAILABLE',
    'start-garbage': 'PROTOCOL_MISMATCH',
  },
  openAbort: { code: 'ABORTED', message: 'Wallet startup aborted.' },
  abort: 'ABORTED',
  abortSettledWithin100ms: true,
  close: 'TIMEOUT',
  closeSettledWithinDeadline: true,
  after: 'resolved',
};
