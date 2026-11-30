// For native engines hosted in a worker (browsers): the wallet owner the SDK connects
// to through runtime.engine.connect(port). Used by @zcashlabs/zcash.js-voting/engine.
import type { NativeTransport } from './runtime/platform.js';
import { startNativeWorker } from './runtime/native-worker.js';

/** Serves one wallet owner over `port` with `transport`, the engine in this worker. */
export function serveNativeWallet(port: MessagePort, transport: NativeTransport): () => void {
  return startNativeWorker(port, transport);
}
