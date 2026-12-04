// The voting engine module (wasm32-wasip1-threads) that `createEngine` from
// @zcashlabs/zcash.js-voting/engine loads by default on Node and in browsers. It is a
// package of its own so that only that engine imports it: React Native bundles, which vote
// on the native core, never reach it (#391).
// The static `new URL(..., import.meta.url)` lets browser bundlers emit it as an asset.
export const wasm = new URL('./engine.wasm', import.meta.url);
