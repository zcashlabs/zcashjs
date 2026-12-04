// Runs inside the simulated React Native environment over the native library, with a
// fault-injecting transport around it (#381): see stalled-native-checks.mjs.
import './hermes-environment.mjs';
import { stalledNativeChecks } from './stalled-native-checks.mjs';

const sdk = await import('../../dist/react-native/index.js');
try {
  console.log(JSON.stringify(await stalledNativeChecks(sdk)));
} finally {
  globalThis.__zakuraNativeClose?.();
}
