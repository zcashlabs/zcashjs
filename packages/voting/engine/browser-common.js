// One engine instance in a browser worker: the module over the shared memory, WASI
// through the file-system worker, and threads spawned by the page (browser.js), which
// never blocks: a worker cannot start while the thread that created it waits on it.
import { wasiImports } from './browser-wasi.js';

export function instantiate({ module, memory, threads, port, cell }) {
  return new WebAssembly.Instance(module, {
    env: { memory },
    wasi_snapshot_preview1: wasiImports(memory, port, cell),
    wasi: {
      'thread-spawn': arg => {
        const tid = Atomics.add(new Int32Array(threads), 0, 1) + 1;
        self.postMessage({ type: 'spawn', tid, arg });
        return tid;
      },
    },
  });
}
