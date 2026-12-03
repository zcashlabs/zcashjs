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
      /installs both @zcashlabs\/zcash.js-native and @zcashlabs\/zcash.js-native-voting/);
    // Without an Expo project root, the working directory (where prebuild runs) is the app.
    assert.doesNotThrow(() => withZakuraNative({}));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
