// The engine module createEngine loads when it is given no `wasm`: the one in
// @zcashlabs/zcash.js-voting-engine, a dependency of this package, kept apart so that
// React Native bundles, which vote on the native core and never import this file, carry
// no engine (#391). A literal import, so bundlers include that package and emit its
// `engine.wasm` as an asset.
import { engineError } from './failure.js';

export const ENGINE_PACKAGE = '@zcashlabs/zcash.js-voting-engine';

/** The installed engine module's URL, or ASSET_UNAVAILABLE: the install is broken. */
export async function packagedEngine() {
  let installed;
  try {
    installed = await import('@zcashlabs/zcash.js-voting-engine');
  } catch (cause) {
    // Fixed text; the loader's error, which may name paths, is the cause (#332).
    throw engineError('ASSET_UNAVAILABLE', `createEngine: the engine module is missing: ${ENGINE_PACKAGE}, `
      + 'a dependency of @zcashlabs/zcash.js-voting, did not load, so the install is broken; reinstall '
      + '@zcashlabs/zcash.js-voting, or pass `wasm`.', cause);
  }
  return installed.wasm;
}
