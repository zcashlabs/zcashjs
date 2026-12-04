// noBackupDirectory() from the native package the app has: the voting build,
// @zcashlabs/zcash.js-native-voting, after `npm run setup:voting`; the wallet build,
// @zcashlabs/zcash.js-native, otherwise. A require() alone in a try block is an optional
// dependency to Metro, so the app bundles with either installed. Only "not installed" is
// passed over: any other failure of an installed package is thrown as it is.
const missing = error => /^Cannot find module|^Requiring unknown module/.test(error?.message ?? '');
let native;
try { native = require('@zcashlabs/zcash.js-native-voting'); } catch (error) { if (!missing(error)) throw error; }
if (!native) {
  try { native = require('@zcashlabs/zcash.js-native'); } catch (error) { if (!missing(error)) throw error; }
}

export const noBackupDirectory = () => native.noBackupDirectory();
