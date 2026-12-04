// The voting engine module (wasm32-wasip1-threads) that `createEngine` from
// @zcashlabs/zcash.js-voting/engine loads by default. It is a package of its own so that
// React Native apps, which run voting on the native core, never install it (#391).
// The static `new URL(..., import.meta.url)` lets browser bundlers emit it as an asset.
export const wasm = new URL('./engine.wasm', import.meta.url);
