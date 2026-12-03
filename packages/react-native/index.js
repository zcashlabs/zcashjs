// Importing this package installs the JSI transport @zcashlabs/zcash.js uses on
// React Native. The SDK imports it itself; apps only need it installed.
import './url';
import { AppState, Platform } from 'react-native';
import install from './install';
import storageDirectory from './storage';

// The platforms this package ships libraries for (its build receipt): a package for one
// platform leaves the other to its counterpart.
install(() => require('./src/NativeZakura').default, undefined,
  { targets: require('./native-build.json').targets, os: Platform.OS });

/** A persistent app directory the OS leaves out of backups, for the wallet database and
 * proving parameters (see storage.js). */
export function noBackupDirectory() {
  return storageDirectory(() => require('./src/NativeZakuraStorage').default);
}

// On the app's memory warning, the SDK releases the proving parameters (~51 MB) it holds
// natively once no proof is using them; the next proof loads them again.
AppState?.addEventListener?.('memoryWarning', () => globalThis[Symbol.for('@zcashlabs/zcash.js/memory-warning')]?.());
