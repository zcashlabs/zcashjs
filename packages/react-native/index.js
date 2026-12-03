// Importing this package installs the JSI transport @zcashlabs/zcash.js uses on
// React Native. The SDK imports it itself; apps only need it installed.
import './url';
import install from './install';

install(() => require('./src/NativeZakura').default);
