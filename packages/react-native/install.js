// Installs the JSI transport @zcashlabs/zcash.js uses on React Native
// (globalThis.__zakuraNative). Shared by every native package: @zcashlabs/zcash.js-native,
// its voting build @zcashlabs/zcash.js-native-voting, and the -android and -ios builds of
// each. They register the same native module, so an app has one package per platform:
// -native (or -native-voting) for both, or -native-android and/or -native-ios (or their
// voting builds). Errors are named ZakuraNativeError so the SDK, which loads whichever
// package the app has, tells them from a package that is not installed.
const OWNER = Symbol.for('@zcashlabs/zcash.js-native/owner');
const PACKAGES = '@zcashlabs/zcash.js-native (the wallet) or @zcashlabs/zcash.js-native-voting (the wallet with voting), '
  + 'or one of their -android and -ios builds per platform';

function failure(message, cause) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { name: 'ZakuraNativeError' });
}

/**
 * Installs the transport from the module `load` returns, once per JS runtime. A package
 * whose `targets` (the platforms it ships) leave out this platform, `os`, does nothing.
 */
module.exports = function install(load, name = require('./package.json').name, { targets, os } = {}) {
  if (targets && os && !targets.includes(os)) return;
  const owner = globalThis[OWNER];
  if (owner && owner !== name) {
    throw failure(`${name}: ${owner} already installed the native module. Install one of ${PACKAGES}, not two for one platform.`);
  }
  if (owner || globalThis.__zakuraNative) return;
  let installed;
  try { installed = load().install(); }
  catch (error) {
    throw failure(`${name}: the native module is not in the app; rebuild the app after installing ${name} (${error?.message ?? error})`, error);
  }
  if (!installed) throw failure(`${name}: native module installation failed`);
  globalThis[OWNER] = name;
};
