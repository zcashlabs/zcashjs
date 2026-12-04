// noBackupDirectory() from whichever native package the example has: @zcashlabs/zcash.js-native
// (package.json), the voting build `npm run setup:voting` puts under that name, or, as CI
// installs them under their own names (scripts/example-from-packs.js --native), its -android
// or -ios build or the voting build of either. An app imports it from the one package it
// installs. Each require() alone in a try block is an optional dependency to Metro, so the
// app bundles with any one of them.
let native;
try { native = require('@zcashlabs/zcash.js-native'); } catch { native = undefined; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-android'); } catch { native = undefined; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-ios'); } catch { native = undefined; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-voting'); } catch { native = undefined; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-voting-android'); } catch { native = undefined; }
if (!native) try { native = require('@zcashlabs/zcash.js-native-voting-ios'); } catch { native = undefined; }

export function noBackupDirectory() {
  if (!native) throw Error('No @zcashlabs/zcash.js-native package is installed: run npm run setup');
  return native.noBackupDirectory();
}
