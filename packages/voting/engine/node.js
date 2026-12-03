// The voting engine on Node: the zcashjs native engine (voting build) compiled for
// wasm32-wasip1-threads, with WASI over node:fs and engine threads as worker_threads.
// Pass the returned transport as `runtime.engine` to createWalletClient and as
// `engine` to createVoting.
import { readFile, stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { wasiImports, createShared } from './wasi.js';
import { bindAbi, declaredMemory, initialize, validPages, sharedMemory } from './abi.js';
import { engineError, failureLatch } from './failure.js';

const closedError = () => engineError('CLOSED', 'voting engine closed');

const thread = new URL('./thread.js', import.meta.url);

/**
 * Instantiates one thread's copy of the engine over the shared memory. `spawn`
 * starts an engine thread; it always runs on the main thread (see createEngine).
 */
export function instantiate({ module, memory, root, shared, threads }, spawn) {
  return new WebAssembly.Instance(module, {
    env: { memory },
    wasi_snapshot_preview1: wasiImports(memory, root, shared),
    wasi: {
      'thread-spawn': arg => {
        const tid = Atomics.add(new Int32Array(threads), 0, 1) + 1;
        spawn(tid, arg);
        return tid;
      },
    },
  });
}

/**
 * Starts the engine. `wasm`: the engine module (path, URL or bytes), by default the
 * one this package ships; `root`: the directory the engine sees as `/`, holding its
 * wallets and voting databases.
 */
export async function createEngine(options) {
  const invalid = message => engineError('INVALID_ARGUMENT', `createEngine: ${message}`);
  if (typeof options !== 'object' || options === null) throw invalid('pass { root }');
  const { wasm = new URL('./engine.wasm', import.meta.url), root, maximumPages = 16384 } = options;
  if (typeof root !== 'string' || root === '') throw invalid('`root`, the directory the engine sees as /, is required');
  if (!(await stat(root).catch(() => undefined))?.isDirectory()) throw invalid(`\`root\` ${root} is not a directory`);
  if (!validPages(maximumPages)) throw invalid('`maximumPages` must be an integer from 1 to 65536');
  if (wasm instanceof URL ? wasm.protocol !== 'file:' : /^https?:/i.test(wasm)) {
    throw invalid(`\`wasm\` ${wasm} is not a path or file URL: fetch it and pass the bytes`);
  }
  const bytes = wasm instanceof Uint8Array ? wasm : wasm instanceof ArrayBuffer ? new Uint8Array(wasm)
    : typeof wasm === 'string' || wasm instanceof URL ? await readFile(wasm)
      : undefined;
  if (!bytes) throw invalid('`wasm` must be a path, file URL, Uint8Array or ArrayBuffer');
  const module = await WebAssembly.compile(bytes);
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
