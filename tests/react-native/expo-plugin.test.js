import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The plugin resolves expo/config-plugins from the app (the working directory); a
// stand-in records the Gradle properties mod instead of running prebuild.
const app = mkdtempSync(join(tmpdir(), 'zcash-expo-plugin-'));
test.after(() => rmSync(app, { recursive: true, force: true }));
mkdirSync(join(app, 'node_modules/expo'), { recursive: true });
writeFileSync(join(app, 'node_modules/expo/package.json'), '{"name":"expo"}');
writeFileSync(join(app, 'node_modules/expo/config-plugins.js'),
  'exports.withGradleProperties = (config, mod) => ({ ...config, gradle: mod({ modResults: [] }).modResults });');
process.chdir(app);
const withZakuraNative = createRequire(import.meta.url)(resolve(import.meta.dirname, '../../packages/react-native/app.plugin.js'));
const buildProperties = deploymentTarget => ['expo-build-properties', { ios: { deploymentTarget }, android: { minSdkVersion: 24 } }];

test('the Expo plugin reads the iOS deployment target from expo-build-properties', () => {
  for (const target of ['15.1', '15.4', '16', '17.0']) {
    assert.doesNotThrow(() => withZakuraNative({ plugins: ['@zcashlabs/zcash.js-native', buildProperties(target)] }), target);
  }
  for (const target of ['15.0', '14.9', '13', 'fifteen']) {
    assert.throws(() => withZakuraNative({ plugins: ['@zcashlabs/zcash.js-native', buildProperties(target)] }), /iOS 15\.1 or newer/, target);
  }
  // Below 15.1 is caught even when the app also sets ios.deploymentTarget.
  assert.throws(() => withZakuraNative({ ios: { deploymentTarget: '16.0' }, plugins: [buildProperties('15.0')] }), /iOS 15\.1/);
});

test('without expo-build-properties the plugin falls back to ios.deploymentTarget, then the Expo default', () => {
  assert.throws(() => withZakuraNative({ ios: { deploymentTarget: '14.0' } }), /iOS 15\.1/);
  assert.throws(() => withZakuraNative({ plugins: ['expo-build-properties'], ios: { deploymentTarget: '14.0' } }), /iOS 15\.1/);
  const config = withZakuraNative({ plugins: ['@zcashlabs/zcash.js-native'] });
  assert.deepEqual(config.gradle, [{ type: 'property', key: 'reactNativeArchitectures', value: 'arm64-v8a,x86_64' }]);
  assert.throws(() => withZakuraNative({ newArchEnabled: false }), /New Architecture/);
});

test('the Expo plugin refuses the legacy architecture on either platform, however it is set', () => {
  const plugin = '@zcashlabs/zcash.js-native';
  for (const [config, platform] of [
    [{ newArchEnabled: false }, /on Android and iOS/],
    [{ android: { newArchEnabled: false } }, /on Android \(/],
    [{ ios: { newArchEnabled: false } }, /on iOS \(/],
    // The per-platform field wins over the top level, as in Expo's own BuildProperties.
    [{ newArchEnabled: true, ios: { newArchEnabled: false } }, /on iOS \(/],
    [{ plugins: [plugin, ['expo-build-properties', { ios: { newArchEnabled: false } }]] }, /on iOS \(/],
    [{ newArchEnabled: true, plugins: [['expo-build-properties', { android: { newArchEnabled: false } }]] }, /on Android \(/],
  ]) {
    assert.throws(() => withZakuraNative(config), platform, JSON.stringify(config));
    assert.throws(() => withZakuraNative(config), /requires the React Native New Architecture/);
  }
  for (const config of [{}, { newArchEnabled: true }, { newArchEnabled: false, android: { newArchEnabled: true }, ios: { newArchEnabled: true } },
    { android: { newArchEnabled: false }, plugins: [['expo-build-properties', { android: { newArchEnabled: true } }]] },
    // An app that builds only iOS is not held to Android's setting.
    { platforms: ['ios'], android: { newArchEnabled: false } }]) {
    assert.doesNotThrow(() => withZakuraNative(config), JSON.stringify(config));
  }
});

test('the Expo plugin refuses an Android minSdkVersion below 24', () => {
  const minSdk = minSdkVersion => ({ plugins: [['expo-build-properties', { android: { minSdkVersion } }]] });
  for (const version of [21, 23, '23']) {
    assert.throws(() => withZakuraNative(minSdk(version)), /requires Android API 24 or newer; the app's minSdkVersion is 2[13]/, String(version));
  }
  assert.throws(() => withZakuraNative(minSdk('twenty-four')), /Android API 24/);
  for (const version of [24, 26, '35']) assert.doesNotThrow(() => withZakuraNative(minSdk(version)), String(version));
  assert.doesNotThrow(() => withZakuraNative({ platforms: ['ios'], ...minSdk(21) }));
});

test('without expo-build-properties the plugin checks the app config\'s android.minSdkVersion', () => {
  assert.throws(() => withZakuraNative({ android: { minSdkVersion: 23 } }), /Android API 24 or newer; the app's minSdkVersion is 23/);
  assert.throws(() => withZakuraNative({ plugins: ['expo-build-properties'], android: { minSdkVersion: 21 } }), /Android API 24/);
  assert.doesNotThrow(() => withZakuraNative({ android: { minSdkVersion: 24 } }));
  // expo-build-properties overrides the app config, as prebuild applies it last.
  assert.throws(() => withZakuraNative({ android: { minSdkVersion: 26 }, plugins: [['expo-build-properties', { android: { minSdkVersion: 23 } }]] }), /is 23/);
  assert.doesNotThrow(() => withZakuraNative({ android: { minSdkVersion: 21 }, plugins: [['expo-build-properties', { android: { minSdkVersion: 24 } }]] }));
  assert.doesNotThrow(() => withZakuraNative({ platforms: ['ios'], android: { minSdkVersion: 21 } }));
});

test('the Expo plugin refuses an app with both -native and -native-voting installed', () => {
  const project = mkdtempSync(join(tmpdir(), 'zcash-expo-project-'));
  try {
    const install = name => {
      mkdirSync(join(project, 'node_modules', name), { recursive: true });
      writeFileSync(join(project, 'node_modules', name, 'package.json'), JSON.stringify({ name }));
    };
    const config = { _internal: { projectRoot: project } };
    install('@zcashlabs/zcash.js-native-voting');
    assert.doesNotThrow(() => withZakuraNative(config));
    install('@zcashlabs/zcash.js-native');
    assert.throws(() => withZakuraNative(config),
      /installs both @zcashlabs\/zcash.js-native and @zcashlabs\/zcash.js-native-voting, the same native module on Android/);
    // One package per platform: an -android and an -ios build together are fine.
    const split = mkdtempSync(join(tmpdir(), 'zcash-expo-split-'));
    try {
      const add = name => {
        mkdirSync(join(split, 'node_modules', name), { recursive: true });
        writeFileSync(join(split, 'node_modules', name, 'package.json'), JSON.stringify({ name }));
      };
      add('@zcashlabs/zcash.js-native-android');
      add('@zcashlabs/zcash.js-native-voting-ios');
      assert.doesNotThrow(() => withZakuraNative({ _internal: { projectRoot: split } }));
      add('@zcashlabs/zcash.js-native-ios');
      assert.throws(() => withZakuraNative({ _internal: { projectRoot: split } }),
        /installs both @zcashlabs\/zcash.js-native-ios and @zcashlabs\/zcash.js-native-voting-ios, the same native module on iOS/);
    } finally {
      rmSync(split, { recursive: true, force: true });
    }
    // Without an Expo project root, the working directory (where prebuild runs) is the app.
    assert.doesNotThrow(() => withZakuraNative({}));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
