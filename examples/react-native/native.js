// noBackupDirectory() from whichever native package the example has: the wallet build,
// @zcashlabs/zcash.js-native (package.json, `npm run setup`); the voting build,
// @zcashlabs/zcash.js-native-voting, which `npm run setup:voting` installs in its place under
// its own name; or, as CI installs them under their own names (scripts/example-from-packs.js
// --native), the -android or -ios build of either. An app imports it from the one package it
// installs. Each require() alone in a try block is an optional dependency to Metro, so the
// app bundles with any one of them. Only "not installed" is passed over: any other failure of
// an installed package is thrown as it is.
const missing = error => /^Cannot find module|^Requiring unknown module/.test(error?.message ?? '');
let native;
try { native = require('@zcashlabs/zcash.js-native'); } catch (error) { if (!missing(error)) throw error; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-android'); } catch (error) { if (!missing(error)) throw error; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-ios'); } catch (error) { if (!missing(error)) throw error; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-voting'); } catch (error) { if (!missing(error)) throw error; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-voting-android'); } catch (error) { if (!missing(error)) throw error; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-voting-ios'); } catch (error) { if (!missing(error)) throw error; }

export function noBackupDirectory() {
  if (!native) throw Error('No @zcashlabs/zcash.js-native package is installed: run npm run setup');
  return native.noBackupDirectory();
}
