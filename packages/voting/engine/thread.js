// One engine thread (wasi thread-spawn). Threads it spawns are started by the main
// thread (see createEngine in node.js), so asking never depends on this thread's loop.
import { parentPort, workerData } from 'node:worker_threads';
import { instantiate } from './node.js';

const { tid, arg, ...context } = workerData;
instantiate(context, (child, childArg) => parentPort.postMessage({ type: 'spawn', tid: child, arg: childArg }))
  .exports.wasi_thread_start(tid, arg);
