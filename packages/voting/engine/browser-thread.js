// One engine thread (wasi thread-spawn), started by the page.
import { instantiate } from './browser-common.js';

self.onmessage = ({ data: { tid, arg, ...context } }) => {
  self.onmessage = null;
  instantiate(context).exports.wasi_thread_start(tid, arg);
};
