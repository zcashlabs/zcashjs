import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// packages/react-native/install.js: how @zcashlabs/zcash.js-native and its voting build,
// @zcashlabs/zcash.js-native-voting (the same file), install the JSI transport.
const install = createRequire(import.meta.url)(resolve(import.meta.dirname, '../../packages/react-native/install.js'));
const OWNER = Symbol.for('@zcashlabs/zcash.js-native/owner');
const reset = () => { delete globalThis.__zakuraNative; delete globalThis[OWNER]; };
const module = (installed = true) => ({ calls: 0, install() { this.calls++; if (installed) globalThis.__zakuraNative = {}; return installed; } });
const named = pattern => error => error.name === 'ZakuraNativeError' && pattern.test(error.message);

test('the transport is installed once, by the package the app has', () => {
  reset();
  try {
    const native = module();
    install(() => native, '@zcashlabs/zcash.js-native-voting');
    install(() => native, '@zcashlabs/zcash.js-native-voting');
    assert.equal(native.calls, 1);
    assert.equal(globalThis[OWNER], '@zcashlabs/zcash.js-native-voting');
  } finally {
    reset();
  }
});

test('the second of -native and -native-voting refuses to run', () => {
  reset();
  try {
    install(() => module(), '@zcashlabs/zcash.js-native');
    assert.throws(() => install(() => module(), '@zcashlabs/zcash.js-native-voting'),
      named(/^@zcashlabs\/zcash.js-native-voting: @zcashlabs\/zcash.js-native already installed the native module\. Install one of .*not two for one platform\.$/));
  } finally {
    reset();
  }
});

test('a package for one platform does nothing on the other, so -android and -ios sit side by side', () => {
  reset();
  try {
    const ios = module(), android = module();
    // On Android: the iOS build skips, the Android build installs.
    install(() => ios, '@zcashlabs/zcash.js-native-ios', { targets: ['ios'], os: 'android' });
    install(() => android, '@zcashlabs/zcash.js-native-android', { targets: ['android'], os: 'android' });
    assert.equal(ios.calls, 0);
    assert.equal(android.calls, 1);
    assert.equal(globalThis[OWNER], '@zcashlabs/zcash.js-native-android');
    // Two packages for one platform: the second refuses.
    assert.throws(() => install(() => module(), '@zcashlabs/zcash.js-native', { targets: ['android', 'ios'], os: 'android' }),
      named(/^@zcashlabs\/zcash.js-native: @zcashlabs\/zcash.js-native-android already installed the native module/));
  } finally {
    reset();
  }
});

test('a missing or failing native module is a ZakuraNativeError', () => {
  reset();
  try {
    assert.throws(() => install(() => { throw new Error("TurboModuleRegistry.getEnforcing(...): 'NativeZakura' could not be found"); },
      '@zcashlabs/zcash.js-native'), named(/not in the app; rebuild the app after installing @zcashlabs\/zcash.js-native/));
    assert.throws(() => install(() => module(false), '@zcashlabs/zcash.js-native'), named(/native module installation failed/));
    assert.equal(globalThis[OWNER], undefined);
  } finally {
    reset();
  }
});
