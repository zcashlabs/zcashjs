// The voting engine's main thread in a browser worker: runs the reactor, answers the
// page's calls, and serves wallet owners for the SDK (runtime.engine.connect).
import { serveNativeWallet } from '@zcashlabs/zcash.js/engine-host';
import { bindAbi, initialize } from './abi.js';
import { instantiate } from './browser-common.js';

let abi;
self.onmessage = ({ data }) => {
  if (data.type === 'init') {
    try {
      const x = instantiate(data).exports;
      initialize(x);
      abi = bindAbi(x, data.memory);
      self.postMessage({ type: 'ready' });
    } catch (error) { self.postMessage({ type: 'failed', message: String(error?.message ?? error), code: error?.code }); }
  } else if (data.type === 'start') {
    abi.start(data.runtime, data.name, data.args).then(
      bytes => self.postMessage({ type: 'result', id: data.id, bytes }, [bytes.buffer]),
      // A trap here (a panic aborts on WASI) fails the whole engine, not just this call (#122).
      error => self.postMessage({ type: 'result', id: data.id, error: String(error?.message ?? error),
        trap: error instanceof WebAssembly.RuntimeError }),
    );
  } else if (data.type === 'wallet') {
    serveNativeWallet(data.port, abi);
  }
};
