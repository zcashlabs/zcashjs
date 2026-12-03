// The voting engine in a browser: the zcashjs native engine (voting build) compiled for
// wasm32-wasip1-threads, run entirely in workers, with its files in OPFS.
//
// - browser-host.js runs the engine's main thread: calls and wallet owners.
// - browser-thread.js runs each engine thread; the page starts them, since it never blocks.
// - browser-fs.js owns every OPFS handle and serves all threads' file calls.
//
// Needs cross-origin isolation (COOP: same-origin, COEP: require-corp or credentialless)
// for shared memory. Pass the engine as `runtime.engine` to createWalletClient (storage
// `native-filesystem`, paths inside the engine's directory) and as `engine` to createVoting.
import { failureLatch } from './failure.js';
import { declaredMemoryPages } from './abi.js';

const once = (target, label) => new Promise((resolve, reject) => {
  target.onmessage = ({ data }) => {
    if (data.type === 'ready') resolve();
    else if (data.type === 'failed') reject(new Error(`${label}: ${data.message}`));
  };
  target.onerror = event => reject(new Error(`${label}: ${event.message ?? 'failed'}`));
});

/**
 * Starts the engine. `wasm`: the engine module (URL, Response or bytes); `directory`:
 * the OPFS directory the engine sees as `/`.
 */
export async function createEngine({ wasm, directory = 'zcash-voting', maximumPages = 16384, initialPages }) {
  if (!globalThis.crossOriginIsolated) {
    throw new Error('The voting engine needs cross-origin isolation (COOP and COEP headers) for shared memory.');
  }
  // Bytes, so the memory can meet the engine's own declared minimum (it grows as the engine
  // does). A precompiled module carries no bytes: pass `initialPages` with it, or the host
  // reserves a generous 1024 pages.
  const bytes = wasm instanceof WebAssembly.Module ? undefined
    : wasm instanceof Uint8Array || wasm instanceof ArrayBuffer ? wasm
      : new Uint8Array(await (wasm instanceof Response ? wasm : await fetch(wasm)).arrayBuffer());
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(bytes);
  const initial = initialPages ?? (bytes ? declaredMemoryPages(bytes) : undefined) ?? 1024;
  const memory = new WebAssembly.Memory({ initial, maximum: maximumPages, shared: true });
  const threads = new SharedArrayBuffer(4);
  const workers = new Set();
  // One literal `new Worker(new URL(...))` per worker, so bundlers emit each one.
  const files = new Worker(new URL('./browser-fs.js', import.meta.url), { type: 'module' });
  workers.add(files);
  const filesReady = once(files, 'voting engine file system');
  files.postMessage({ type: 'init', memory, directory });
  await filesReady;
  // A port and wake-up cell to the file-system worker, for one engine thread.
  const fileChannel = () => {
    const { port1, port2 } = new MessageChannel();
    const cell = new SharedArrayBuffer(8);
    files.postMessage({ type: 'connect', port: port1, cell }, [port1]);
    return { port: port2, cell };
  };
  const latch = failureLatch();
  // Every engine thread's file calls go through this worker: losing it fails the engine.
  files.onerror = event => latch.trip(event.message ?? 'the file-system worker failed');
  const spawner = target => {
    // A trapped engine thread (a panic aborts on WASI) fails the whole engine (#122).
    target.onerror = event => latch.trip(event.message ?? 'an engine thread failed');
    return ({ data }) => {
      if (data?.type !== 'spawn') return;
      const thread = new Worker(new URL('./browser-thread.js', import.meta.url), { type: 'module' });
      workers.add(thread);
      thread.onmessage = spawner(thread);
      const { port, cell } = fileChannel();
      thread.postMessage({ module, memory, threads, port, cell, tid: data.tid, arg: data.arg }, [port]);
    };
  };

  const host = new Worker(new URL('./browser-host.js', import.meta.url), { type: 'module' });
  workers.add(host);
  const hostReady = once(host, 'voting engine');
  const { port, cell } = fileChannel();
  host.postMessage({ type: 'init', module, memory, threads, port, cell }, [port]);
  await hostReady;
  const pending = new Map();
  let nextId = 0, closed = false;
  const spawn = spawner(host);
  host.onmessage = event => {
    const { data } = event;
    if (data?.type === 'result') {
      const call = pending.get(data.id);
      pending.delete(data.id);
      if (data.trap) latch.trip(data.error);
      if (data.error) call?.reject(latch.failure ?? new Error(data.error)); else call?.resolve(data.bytes);
    } else spawn(event);
  };
  const open = () => {
    if (closed) throw new Error('voting engine closed');
    latch.check();
  };
  return Object.freeze({
    /** Calls the engine: runtime 0 for stateless calls. Resolves with the encoded result. */
    start(runtime, name, args) {
      open();
      const id = ++nextId;
      return latch.guard(new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        host.postMessage({ type: 'start', id, runtime, name, args });
      }));
    },
    /** For the SDK (runtime.engine): serves a wallet owner over `port` in the engine. */
    connect(walletPort) {
      open();
      host.postMessage({ type: 'wallet', port: walletPort }, [walletPort]);
    },
    /** Stops every engine worker. Close wallets and voting first. */
    async close() {
      closed = true;
      for (const target of workers) target.terminate();
      workers.clear();
      for (const call of pending.values()) call.reject(new Error('voting engine closed'));
      pending.clear();
    },
  });
}
