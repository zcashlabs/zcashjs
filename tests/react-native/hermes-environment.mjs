// Make Node present the platform surface React Native (Hermes) gives the SDK:
// no WebAssembly, workers, MessageChannel, WebCrypto, structuredClone, TextDecoder,
// AbortSignal.any/timeout, process.getBuiltinModule or JSON.parse source text;
// navigator.product is ReactNative.
// Test infrastructure (the FIFO stand-in for the JSI module) keeps Node's encoder.
globalThis[Symbol.for('zcash.test.TextEncoder')] = TextEncoder;
Object.defineProperty(process, 'versions', { value: {}, configurable: true });
// Node's AbortSignal, like React Native 0.88's, keeps its state on a symbol a Proxy forwards:
// without getBuiltinModule the SDK must still admit it (#216).
delete process.getBuiltinModule;
Object.defineProperty(globalThis, 'navigator', { value: { product: 'ReactNative' }, configurable: true });
for (const name of ['WebAssembly', 'structuredClone', 'MessageChannel', 'MessagePort', 'Worker', 'TextDecoder',
  'SharedArrayBuffer', 'FinalizationRegistry']) delete globalThis[name];
Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
// Hermes has no Symbol.asyncIterator (Node's cannot be deleted; see hermes/run.mjs).
delete AbortSignal.any;
delete AbortSignal.timeout;
// React Native's abort-controller polyfill has no reason or throwIfAborted.
delete AbortSignal.prototype.throwIfAborted;
delete AbortSignal.prototype.reason;
delete globalThis.TextEncoder;
const parse = JSON.parse;
JSON.parse = function (text, reviver) {
  return typeof reviver === 'function' ? parse(text, function (key, value) { return reviver.call(this, key, value); }) : parse(text);
};
