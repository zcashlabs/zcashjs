// Importing this package installs the JSI transport @zcashlabs/zcash.js uses on
// React Native. The SDK imports it itself; apps only need it installed.
import './url';
import { Platform } from 'react-native';
import install from './install';

// The platforms this package ships libraries for (its build receipt): a package for one
// platform leaves the other to its counterpart.
install(() => require('./src/NativeZakura').default, undefined,
  { targets: require('./native-build.json').targets, os: Platform.OS });
