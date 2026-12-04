// What React Native sets up around Hermes before app code runs (the host adds
// timers and performance): console, navigator.product, queueMicrotask, URL, and the
// AbortController/AbortSignal React Native installs (run.mjs resolves this import):
// up to 0.86 the abort-controller polyfill,
//   polyfillGlobal('AbortController', () => require('abort-controller/dist/abort-controller').AbortController);
// from 0.87 its own src/private/webapis/dom/abort-api.
import { AbortController, AbortSignal, Event, processShim } from 'zakura-test:abort-api';
import { URL, URLSearchParams } from 'zakura-test:rn-url';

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

// React Native's own URL and URLSearchParams (run.mjs resolves this import to this React
// Native version's Libraries/Blob/URL.js), installed as React Native installs them. Up to
// 0.79 most URL components throw "not implemented"; the companion package replaces them.
globalThis.URL = URL;
globalThis.URLSearchParams = URLSearchParams;

// React Native 0.87+'s EventTarget dispatches only its own Event class.
if (Event) globalThis.Event = Event;
// Test-only: the shared signer checks dispatch a synthetic `new Event('abort')`.
// React Native has no global Event; event-target-shim accepts any { type } object.
if (typeof globalThis.Event !== 'function') {
  globalThis.Event = class Event {
    constructor(type) { this.type = String(type); }
  };
}

// What app code sees before the SDK loads, for entry.mjs to compare after (#343).
globalThis.__beforeSdk = {
  asyncIterator: typeof Symbol.asyncIterator,
  structuredClone: typeof globalThis.structuredClone,
  abort: AbortController.prototype.abort,
  reason: 'reason' in AbortSignal.prototype,
  throwIfAborted: typeof AbortSignal.prototype.throwIfAborted,
  abortStatic: typeof AbortSignal.abort,
};
