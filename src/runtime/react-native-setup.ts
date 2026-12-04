// React Native platform services: SHA-256 and proving parameters through the native
// module. Global fallbacks are installed earlier by react-native-globals.ts.
import { installSha256 } from '../hash.js';
import { installNativeProving, nativeResidencyPolicy } from '../wallet/proving-assets.js';
import { nativeTransport } from './platform.js';
import type { createStatelessBindings } from './native-glue.mjs';

// Loaded lazily: the glue is only needed once the native transport is used.
let native: ReturnType<typeof createStatelessBindings> | undefined;
let loading: Promise<ReturnType<typeof createStatelessBindings>> | undefined;
const bindings = () => loading ??= import('./native-glue.mjs')
  .then(glue => native = glue.createStatelessBindings(nativeTransport()));
installSha256(async bytes => (await bindings()).sha256(bytes));
void bindings().catch(() => { /* Reported when first used. */ });
// The ~51 MB of parameters a proof loads are released a minute after the last proof, or
// on the app's memory warning (raised by the native package), not kept for the life of
// the process (#285). The next proof loads and verifies them again.
// The unload runs on the native file thread, after the loads queued before it (#350).
const residency = nativeResidencyPolicy(() => {
  native?.proving_unload().catch(() => { /* Still loaded; the next idle period tries again. */ });
});
installNativeProving(async (path, sha256, length) => {
  if (!native) throw 'ASSET_UNAVAILABLE';
  return native.proving_load(path, sha256, length);
}, residency);
(globalThis as Record<symbol, unknown>)[Symbol.for('@zcashlabs/zcash.js/memory-warning')] = () => residency.pressure();
