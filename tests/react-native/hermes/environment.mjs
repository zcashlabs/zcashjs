// What React Native sets up around Hermes before app code runs (the host adds
// timers and performance): console, navigator.product, queueMicrotask, and the
// AbortController/AbortSignal React Native installs (run.mjs resolves this import):
// up to 0.86 the abort-controller polyfill,
//   polyfillGlobal('AbortController', () => require('abort-controller/dist/abort-controller').AbortController);
// from 0.87 its own src/private/webapis/dom/abort-api.
import { AbortController, AbortSignal, Event, processShim } from 'zakura-test:abort-api';

const print = (...args) => globalThis.__hostPrint(args.map(String).join(' '));
globalThis.console = {
  log: print, info: print, warn: print, error: print, debug: () => {}, trace: () => {}, group: () => {}, groupEnd: () => {},
  assert: (condition, ...args) => { if (!condition) print('Assertion failed:', ...args); },
};
globalThis.navigator = { product: 'ReactNative' };
// Many apps install a `process` shim that sets versions.node (the `process` package,
// node-libs-react-native). The React Native 0.87+ lane runs everything with one, the
// earlier lane without: neither may make the SDK treat React Native as Node (#342).
if (processShim) globalThis.process = { versions: { node: '18.0.0' }, env: {} };
// Metro's prelude defines `global` (React Native's own modules, such as the abort-api, use it).
if (typeof globalThis.global === 'undefined') globalThis.global = globalThis;
if (typeof globalThis.queueMicrotask !== 'function') globalThis.queueMicrotask = callback => Promise.resolve().then(callback);
globalThis.AbortController = AbortController;
globalThis.AbortSignal = AbortSignal;
// React Native 0.87+'s AbortSignal.any holds dependents strongly; the SDK must not call it (#301).
globalThis.__abortAnyCalls = 0;
if (typeof AbortSignal.any === 'function') {
  const any = AbortSignal.any;
  AbortSignal.any = function (signals) {
    globalThis.__abortAnyCalls++;
    return any.call(this, signals);
  };
}

// React Native's built-in URL (Libraries/Blob/URL.js): href and toString work, most
// components throw "not implemented". The companion package replaces it.
class ReactNativeURL {
  constructor(url, base) {
    this._url = base === undefined ? String(url) : `${String(base).replace(/\/$/, '')}/${String(url).replace(/^\//, '')}`;
  }
  get href() { return this._url; }
  toString() { return this._url; }
  static createObjectURL() { throw new Error('Cannot create URL for blob!'); }
  static revokeObjectURL() {}
}
for (const name of ['hostname', 'pathname', 'port', 'protocol', 'username', 'password', 'search', 'hash', 'host', 'origin']) {
  Object.defineProperty(ReactNativeURL.prototype, name, {
    get() { throw new Error(`URL.${name} is not implemented`); },
    set() { throw new Error(`URL.${name} is not implemented`); },
  });
}
globalThis.URL = ReactNativeURL;
globalThis.URLSearchParams = class URLSearchParams {};

// React Native 0.87+'s EventTarget dispatches only its own Event class.
if (Event) globalThis.Event = Event;
// Test-only: the shared signer checks dispatch a synthetic `new Event('abort')`.
// React Native has no global Event; event-target-shim accepts any { type } object.
if (typeof globalThis.Event !== 'function') {
  globalThis.Event = class Event {
    constructor(type) { this.type = String(type); }
  };
}
