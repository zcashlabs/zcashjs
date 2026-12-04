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
import { compile, engineError, failureLatch, startFailure } from './failure.js';
import { declaredMemory, sharedMemory, validPages } from './abi.js';
import { packagedEngine } from './packaged.js';

const closedError = () => engineError('CLOSED', 'voting engine closed');

// A worker whose script never loads reports a bare event with no message. Usually the
// bundle kept a worker's `new URL(...)` without emitting its file, as plain rolldown and
// Rollup do.
// The browser's own text (which may name the script's URL) stays in `cause` (#332).
const workerFailure = (label, event) => event?.message
  ? engineError('RUNTIME_UNAVAILABLE', `${label} failed to start.`, new Error(String(event.message)))
  : engineError('RUNTIME_UNAVAILABLE', `${label}: its script did not load. Bundle the engine with a bundler that `
    + 'emits each `new Worker(new URL(..., import.meta.url))` as its own chunk (webpack 5, Vite); '
    + 'plain rolldown or Rollup need a worker plugin');

/** Resolves when `target` reports ready; other messages go to `onmessage`. */
const once = (target, label, onmessage) => new Promise((resolve, reject) => {
  target.onmessage = event => {
    const { data } = event;
    if (data?.type === 'ready') resolve();
    else if (data?.type === 'failed') {
      reject(engineError(data.code ?? 'RUNTIME_UNAVAILABLE', `${label} failed to start.`, new Error(String(data.message))));
    }
    else onmessage?.(event);
  };
  target.onerror = event => reject(workerFailure(label, event));
});

/**
 * Starts the engine. `wasm`: the engine module (URL, Response or bytes), by default
 * the one @zcashlabs/zcash.js-voting-engine installs; `directory`: the OPFS directory
 * the engine sees as `/`.
 */
export function createEngine(options) {
  // Every rejection is a VotingError (#332).
  return start(options).catch(error => { throw startFailure(error); });
}

async function start(options = {}) {
  const invalid = message => engineError('INVALID_ARGUMENT', `createEngine: ${message}`);
  if (typeof options !== 'object' || options === null) throw invalid('pass { directory } or nothing');
  const { wasm: given, directory = 'zcash-voting', maximumPages = 16384, initialPages } = options;
  if (given !== undefined
    && !(typeof given === 'string' || [URL, Response, Uint8Array, ArrayBuffer, WebAssembly.Module].some(type => given instanceof type))) {
    throw invalid('`wasm` must be a URL, Response, Uint8Array, ArrayBuffer or WebAssembly.Module');
  }
  if (typeof directory !== 'string' || directory === '') throw invalid('`directory` must be a non-empty string');
  if (!validPages(maximumPages)) throw invalid('`maximumPages` must be an integer from 1 to 65536');
  if (initialPages !== undefined && !validPages(initialPages)) throw invalid('`initialPages` must be an integer from 1 to 65536');
  if (!globalThis.crossOriginIsolated) {
    throw engineError('RUNTIME_UNAVAILABLE', 'The voting engine needs cross-origin isolation (COOP and COEP headers) for shared memory.');
  }
  const wasm = given ?? await packagedEngine();
  // Bytes, so the memory can meet the engine's own declared minimum (it grows as the engine
  // does). A precompiled module carries no bytes: pass `initialPages` with it, or the host
  // reserves a generous 1024 pages.
  // No URL in the message (#332): the HTTP status is `status`, a fetch failure the `cause`.
  const unavailable = (cause, extra) => engineError('ASSET_UNAVAILABLE',
    'createEngine: the engine module did not load.', cause, extra);
  const response = wasm instanceof Response ? wasm : typeof wasm === 'string' || wasm instanceof URL
    ? await fetch(wasm).catch(error => { throw unavailable(error); }) : undefined;
  if (response && !response.ok) throw unavailable(undefined, { status: response.status });
  const bytes = wasm instanceof WebAssembly.Module ? undefined
    : response ? new Uint8Array(await response.arrayBuffer()) : wasm;
  const module = wasm instanceof WebAssembly.Module ? wasm : await compile(bytes);
  const declared = bytes ? declaredMemory(bytes) : undefined;
  const memory = sharedMemory(initialPages ?? declared?.initial ?? 1024, declared?.maximum, maximumPages);
  const threads = new SharedArrayBuffer(4);
  const workers = new Set();
  const stop = () => {
    for (const target of workers) target.terminate();
    workers.clear();
  };
  // One literal `new Worker(new URL(...))` per worker, so bundlers emit each one.
  const files = new Worker(new URL('./browser-fs.js', import.meta.url), { type: 'module' });
  workers.add(files);
  const filesReady = once(files, 'voting engine file system');
  files.postMessage({ type: 'init', memory, directory });
  // A failed start stops every worker it started: the file system's exclusive OPFS handles
  // would otherwise keep a retry on the same directory out.
  try { await filesReady; } catch (error) { stop(); throw error; }
  // A port and wake-up cell to the file-system worker, for one engine thread.
  const fileChannel = () => {
    const { port1, port2 } = new MessageChannel();
    const cell = new SharedArrayBuffer(8);
    files.postMessage({ type: 'connect', port: port1, cell }, [port1]);
    return { port: port2, cell };
  };
  const latch = failureLatch();
  // Every engine thread's file calls go through this worker: losing it fails the engine.
  files.onerror = event => latch.trip(event.message || 'the file-system worker failed');
  // A trapped engine thread (a panic aborts on WASI) fails the whole engine (#122).
  const crashed = event => latch.trip(event.message || 'an engine thread failed');
  // Starts the engine thread a worker asks for: always here, never from a worker that may block.
  const spawn = ({ data }) => {
    if (data?.type !== 'spawn') return;
    const thread = new Worker(new URL('./browser-thread.js', import.meta.url), { type: 'module' });
    workers.add(thread);
    thread.onmessage = spawn;
    thread.onerror = crashed;
    const { port, cell } = fileChannel();
    thread.postMessage({ module, memory, threads, port, cell, tid: data.tid, arg: data.arg }, [port]);
  };

  const host = new Worker(new URL('./browser-host.js', import.meta.url), { type: 'module' });
  workers.add(host);
  // The reactor's initialization may start threads and wait on them: serve them meanwhile.
  const hostReady = once(host, 'voting engine', spawn);
  const { port, cell } = fileChannel();
  host.postMessage({ type: 'init', module, memory, threads, port, cell }, [port]);
  try { await latch.guard(hostReady); } catch (error) { stop(); throw error; }
  host.onerror = crashed;
  const pending = new Map();
  let nextId = 0, closed = false;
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
    if (closed) throw closedError();
    latch.check();
  };
  return Object.freeze({
    /** Calls the engine: runtime 0 for stateless calls. Resolves with the encoded result. */
    async start(runtime, name, args) {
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
      stop();
      for (const call of pending.values()) call.reject(closedError());
      pending.clear();
    },
  });
}
