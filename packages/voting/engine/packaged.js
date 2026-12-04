// The engine module createEngine loads when it is given no `wasm`: the one in
// @zcashlabs/zcash.js-voting-engine, a package of its own so that React Native apps,
// which vote on the native core, never install it (#391). A literal import, so bundlers
// include that package and emit its `engine.wasm` as an asset.
import { engineError } from './failure.js';

export const ENGINE_PACKAGE = '@zcashlabs/zcash.js-voting-engine';

/** The installed engine module's URL, or ASSET_UNAVAILABLE naming the package to install. */
export async function packagedEngine() {
  let installed;
  try {
    installed = await import('@zcashlabs/zcash.js-voting-engine');
  } catch (cause) {
    throw Object.assign(engineError('ASSET_UNAVAILABLE', `createEngine: no engine module: install ${ENGINE_PACKAGE} `
      + `(the same version as @zcashlabs/zcash.js-voting), or pass \`wasm\` (${cause?.message ?? cause})`), { cause });
  }
  return installed.wasm;
}
