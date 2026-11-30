// One engine thread (wasi thread-spawn): the same module over the shared memory.
import { workerData } from 'node:worker_threads';
import { instantiate } from './node.js';

const { tid, arg, ...context } = workerData;
instantiate(context).exports.wasi_thread_start(tid, arg);
