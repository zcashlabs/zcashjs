// The voting engine on Node: the zcashjs native engine (voting build) compiled for
// wasm32-wasip1-threads, with WASI over node:fs and engine threads as worker_threads.
// Pass the returned transport as `runtime.engine` to createWalletClient and as
// `engine` to createVoting.
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { wasiImports, createShared } from './wasi.js';

const PENDING = 3;
const thread = new URL('./thread.js', import.meta.url);

/** Instantiates one thread's copy of the engine over the shared memory. */
export function instantiate({ module, memory, root, shared, threads, workers }) {
  return new WebAssembly.Instance(module, {
    env: { memory },
    wasi_snapshot_preview1: wasiImports(memory, root, shared),
    wasi: {
      'thread-spawn': arg => {
        const tid = Atomics.add(new Int32Array(threads), 0, 1) + 1;
        const worker = new Worker(thread, { workerData: { module, memory, root, shared, threads, tid, arg } });
        worker.unref();
        // An engine thread that fails leaves its callers waiting; report it.
        worker.on('error', error => { console.error(`voting engine thread ${tid} failed:`, error); });
        workers?.add(worker);
        return tid;
      },
    },
  });
}

/**
 * Starts the engine. `wasm`: the engine module (path, URL or bytes); `root`: the
 * directory the engine sees as `/`, holding its wallets and voting databases.
 */
export function createEngine({ wasm, root, maximumPages = 16384 }) {
  const module = new WebAssembly.Module(wasm instanceof Uint8Array ? wasm : readFileSync(wasm));
  const memory = new WebAssembly.Memory({ initial: 80, maximum: maximumPages, shared: true });
  const workers = new Set();
  const context = { module, memory, root, shared: createShared(), threads: new SharedArrayBuffer(4), workers };
  const x = instantiate(context).exports;
  if (typeof x._initialize !== 'function') throw new Error('voting engine module is not a WASI reactor');
  x._initialize();
  if (x.zb_abi_version() !== 1) throw new Error('voting engine ABI mismatch');
  const u8 = () => new Uint8Array(memory.buffer);
  const encoder = new TextEncoder();
  // ZbBuffer { ptr, len } comes back through an out-pointer and is freed by pointer.
  const result = x.__wbindgen_malloc(8, 4);
  const take = () => {
    const v = new DataView(memory.buffer);
    const ptr = v.getUint32(result, true), len = v.getUint32(result + 4, true);
    const bytes = u8().slice(ptr, ptr + len);
    x.zb_buffer_free(result);
    return bytes;
  };
  const start = (runtime, name, args) => {
    const nameBytes = encoder.encode(name);
    const n = Math.max(nameBytes.length, 1), a = Math.max(args.length, 1);
    const namePtr = x.__wbindgen_malloc(n, 1), argsPtr = x.__wbindgen_malloc(a, 1);
    u8().set(nameBytes, namePtr);
    u8().set(args, argsPtr);
    try {
      return x.zb_call_start(BigInt(runtime), namePtr, nameBytes.length, argsPtr, args.length);
    } finally {
      x.__wbindgen_free(namePtr, n, 1);
      x.__wbindgen_free(argsPtr, a, 1);
    }
  };
  let closed = false;
  const open = () => { if (closed) throw new Error('voting engine closed'); };
  return Object.freeze({
    call(runtime, name, args) {
      open();
      x.zb_call_wait(result, start(runtime, name, args));
      return take();
    },
    start(runtime, name, args) {
      open();
      const ticket = start(runtime, name, args);
      return new Promise((resolve, reject) => {
        const poll = () => {
          try {
            x.zb_call_poll(result, ticket);
            const bytes = take();
            if (bytes.length === 1 && bytes[0] === PENDING) setTimeout(poll, 2);
            else resolve(bytes);
          } catch (error) { reject(error); }
        };
        poll();
      });
    },
    createRuntime() {
      open();
      const id = x.zb_runtime_create();
      if (id === 0n) throw new Error('RUNTIME_UNAVAILABLE');
      return Number(id);
    },
    destroyRuntime(runtime) { if (!closed) x.zb_runtime_destroy(BigInt(runtime)); },
    /** Stops every engine thread. Close wallets and voting first. */
    async close() {
      closed = true;
      await Promise.all([...workers].map(worker => worker.terminate()));
      workers.clear();
    },
  });
}
