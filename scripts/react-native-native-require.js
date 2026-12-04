// How dist/react-native/index.js loads the app's native package: the bundle's banner
// (scripts/build-react-native.js).
//
// The app has one of the native packages, which installs the JSI transport
// (globalThis.__zakuraNative) on load: @zcashlabs/zcash.js-native, its voting build
// @zcashlabs/zcash.js-native-voting, or the -android or -ios build of either (a package
// for the other platform does nothing). Each require() alone in a try block is an
// optional dependency to Metro (allowOptionalDependencies, on in React Native's and
// Expo's Metro configs), so the bundle resolves with any of them installed.
//
// Only "not installed" is swallowed: the module-not-found error for that exact
// specifier. Metro throws `Cannot find module '<name>'` for a missing optional
// dependency in development and a bare `Cannot find module` in release bundles; Metro
// 0.82 and earlier (Expo 53, React Native 0.79) instead give it a module id the bundle
// does not define, and requiring it throws `Requiring unknown module "<id>".` (with a hint
// after it in development). Node
// and Jest name the specifier the same way. Any other error (a package's own
// ZakuraNativeError, or a failure inside an installed package such as a missing file or
// a module that is not transformed) is rethrown as it is, instead of turning into a
// misleading RUNTIME_UNAVAILABLE ("not installed") later. With no package, the SDK
// reports RUNTIME_UNAVAILABLE when it first needs the transport.
import { NATIVE_PACKAGES } from './check-react-native-package.js';

/** The banner's lines: one try block per native package, after the shared check. */
export function nativeRequireBanner(names = NATIVE_PACKAGES.map(({ name }) => name)) {
  return [
    'function __zcashNativeMissing(error, name) {',
    // ES modules on Node, as the simulated React Native runs load the bundle, have no
    // require(): their test stand-in installs the transport instead.
    "  if (typeof require !== 'function') return;",
    // Not instanceof Error: Jest's resolver throws from another realm.
    "  const message = error?.name !== 'ZakuraNativeError' && typeof error?.message === 'string' ? error.message : '';",
    "  if (message === 'Cannot find module' || message.startsWith(`Cannot find module '${name}'`)) return;",
    '  if (/^Requiring unknown module "\\d+"\\./.test(message)) return;',
    '  throw error;',
    '}',
    ...names.map(name => `try { require(${JSON.stringify(name)}); } catch (error) { __zcashNativeMissing(error, ${JSON.stringify(name)}); }`),
  ];
}
