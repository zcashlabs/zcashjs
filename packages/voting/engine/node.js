// The voting engine on Node: the zcashjs native engine (voting build) compiled for
// wasm32-wasip1-threads, with WASI over node:fs and engine threads as worker_threads.
// Pass the returned transport as `runtime.engine` to createWalletClient and as
// `engine` to createVoting.
import { readFile, stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { createShared, instantiate } from './wasi.js';
import { bindAbi, declaredMemory, initialize, validPages, sharedMemory } from './abi.js';
import { compile, engineError, failureLatch, startFailure } from './failure.js';
import { packagedEngine } from './packaged.js';

const closedError = () => engineError('CLOSED', 'voting engine closed');

const thread = new URL('./thread.js', import.meta.url);

/**
 * Starts the engine. `wasm`: the engine module (path, URL or bytes), by default the
 * one @zcashlabs/zcash.js-voting-engine installs; `root`: the directory the engine
 * sees as `/`, holding its wallets and voting databases.
 */
export function createEngine(options) {
  // Every rejection is a VotingError (#332).
  return start(options).catch(error => { throw startFailure(error); });
}

async function start(options) {
  const invalid = message => engineError('INVALID_ARGUMENT', `createEngine: ${message}`);
  if (typeof options !== 'object' || options === null) throw invalid('pass { root }');
  const { root, maximumPages = 16384 } = options;
  if (typeof root !== 'string' || root === '') throw invalid('`root`, the directory the engine sees as /, is required');
  if (!(await stat(root).catch(() => undefined))?.isDirectory()) throw invalid('`root` is not a directory');
  if (!validPages(maximumPages)) throw invalid('`maximumPages` must be an integer from 1 to 65536');
  const wasm = options.wasm === undefined ? await packagedEngine() : options.wasm;
  if (wasm instanceof URL ? wasm.protocol !== 'file:' : /^https?:/i.test(wasm)) {
    throw invalid('`wasm` is not a path or file URL: fetch it and pass the bytes');
  }
  const bytes = wasm instanceof Uint8Array ? wasm : wasm instanceof ArrayBuffer ? new Uint8Array(wasm)
    : typeof wasm === 'string' || wasm instanceof URL ? await readFile(wasm).catch(error => {
      // The file system's error, which names the path, is the cause (#332).
      throw engineError('ASSET_UNAVAILABLE', 'createEngine: the engine module could not be read.', error);
    })
      : undefined;
  if (!bytes) throw invalid('`wasm` must be a path, file URL, Uint8Array or ArrayBuffer');
  const module = await compile(bytes);
  // The engine's own declared limits: it grows as the engine does.
  const declared = declaredMemory(bytes);
  const memory = sharedMemory(declared?.initial ?? 80, declared?.maximum, maximumPages);
  const workers = new Set();
  const latch = failureLatch();
  const context = { module, memory, root, shared: createShared(), threads: new SharedArrayBuffer(4) };
  // Every engine thread is started here, on the main thread, which never blocks on the
  // engine. A worker started by another engine thread would not come up while that
  // thread waits for it (a prover waiting on its pool), so engine threads ask the main
  // thread to start their threads instead.
  const spawn = (tid, arg) => {
    const worker = new Worker(thread, { workerData: { ...context, tid, arg } });
    worker.unref();
    worker.on('message', message => { if (message?.type === 'spawn') spawn(message.tid, message.arg); });
    // A trapped engine thread (a panic aborts on WASI) fails the whole engine (#122).
    worker.on('error', error => latch.trip(error));
    workers.add(worker);
  };
  const stop = async () => {
    await Promise.all([...workers].map(worker => worker.terminate()));
    workers.clear();
  };
  let abi;
  try {
    const x = instantiate(context, spawn).exports;
    initialize(x);
    abi = bindAbi(x, memory);
  } catch (error) {
    // Threads the engine started while initializing must not outlive the failure.
    await stop();
    throw error;
  }
  let closed = false;
  const open = () => { if (closed) throw closedError(); latch.check(); };
  // A trap on this thread fails the engine the same way.
  const trapped = error => {
    if (error instanceof WebAssembly.RuntimeError) latch.trip(error);
    throw latch.failure ?? error;
  };
  return Object.freeze({
    call(runtime, name, args) {
      open();
      try { return abi.call(runtime, name, args); } catch (error) { return trapped(error); }
    },
    // Async, so a closed or failed engine rejects rather than throws, like every call that waits.
    async start(runtime, name, args) {
      open();
      let started;
      const stopped = () => (closed ? closedError() : latch.failure);
      try { started = abi.start(runtime, name, args, stopped); } catch (error) { trapped(error); }
      return latch.guard(started.catch(trapped));
    },
    createRuntime() { open(); return abi.createRuntime(); },
    destroyRuntime(runtime) { if (!closed) abi.destroyRuntime(runtime); },
    /** Stops every engine thread. Close wallets and voting first. */
    async close() {
      closed = true;
      await stop();
    },
  });
}
