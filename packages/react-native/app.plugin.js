// Expo config plugin. Expo Go cannot load native modules: use a development build
// (`npx expo prebuild` / `eas build`). The module needs the New Architecture and
// iOS 15.1+; this plugin checks both, and limits Android to the 64-bit ABIs the
// native library ships (arm64-v8a, x86_64).
// Resolved from the app (Expo runs prebuild in the project root), so a linked or
// hoisted copy of this package uses the app's own Expo.
const { withGradleProperties } = require(require.resolve('expo/config-plugins', { paths: [process.cwd(), __dirname] }));

const ANDROID_ABIS = 'arm64-v8a,x86_64';
const IOS_MINIMUM = [15, 1];

// Expo apps set the iOS deployment target through the expo-build-properties plugin
// (`["expo-build-properties", { "ios": { "deploymentTarget": "15.1" } }]`); without it,
// prebuild uses the Expo SDK's default, which is 15.1 for every SDK that supports
// React Native 0.77.
function iosDeploymentTarget(config) {
  for (const plugin of config.plugins ?? []) {
    const [name, options] = Array.isArray(plugin) ? plugin : [plugin];
    if (name === 'expo-build-properties' && options?.ios?.deploymentTarget != null) return String(options.ios.deploymentTarget);
  }
  return config.ios?.deploymentTarget == null ? undefined : String(config.ios.deploymentTarget);
}

module.exports = function withZakuraNative(config) {
  if (config.newArchEnabled === false) {
    throw new Error('@zcashlabs/zcash.js-native requires the React Native New Architecture (newArchEnabled).');
  }
  const target = iosDeploymentTarget(config);
  if (target !== undefined) {
    const [major = Number.NaN, minor = 0] = target.trim().split('.').map(Number);
    if (!(major > IOS_MINIMUM[0] || (major === IOS_MINIMUM[0] && minor >= IOS_MINIMUM[1]))) {
      throw new Error(`@zcashlabs/zcash.js-native requires iOS 15.1 or newer; the app's iOS deployment target is ${target}.`);
    }
  }
  return withGradleProperties(config, config => {
    const properties = config.modResults;
    const existing = properties.find(item => item.type === 'property' && item.key === 'reactNativeArchitectures');
    if (existing) {
      // The template default lists all four ABIs: keep only the supported ones.
      const kept = existing.value.split(',').map(abi => abi.trim()).filter(abi => ANDROID_ABIS.split(',').includes(abi));
      if (!kept.length) {
        throw new Error(`@zcashlabs/zcash.js-native ships only ${ANDROID_ABIS}; reactNativeArchitectures lists none of them.`);
      }
      existing.value = kept.join(',');
    } else {
      properties.push({ type: 'property', key: 'reactNativeArchitectures', value: ANDROID_ABIS });
    }
    return config;
  });
};
