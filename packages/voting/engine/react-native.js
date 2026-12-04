// `@zcashlabs/zcash.js-voting/engine` under Metro's `react-native` condition. On React
// Native voting runs on the native core (@zcashlabs/zcash.js-native-voting), so this entry
// never imports the WebAssembly engine or its package: an app bundle carries no
// engine.wasm even when it imports this subpath (#391).
import { engineError } from './failure.js';

export async function createEngine() {
  throw engineError('RUNTIME_UNAVAILABLE', 'createEngine is for Node and browsers. On React Native, voting runs on '
    + '@zcashlabs/zcash.js-native-voting: pass no engine to createWalletClient or createVoting.');
}
