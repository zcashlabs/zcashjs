// Expo config plugin. Expo Go cannot load native modules: use a development build
// (`npx expo prebuild` / `eas build`). The module needs the New Architecture on both
// platforms, iOS 15.1+ and Android API 24+; this plugin checks them, and limits Android
// to the 64-bit ABIs the native library ships (arm64-v8a, x86_64). It leaves the app's
// backup settings (android:allowBackup and its backup rules) alone: the wallet belongs in
// noBackupDirectory(), which no backup includes whatever those settings say.
// Resolved from the app (Expo runs prebuild in the project root), so a linked or
// hoisted copy of this package uses the app's own Expo.
const { withGradleProperties } = require(require.resolve('expo/config-plugins', { paths: [process.cwd(), __dirname] }));

// Shared by every native package (the wallet, its voting build, and the -android and
// -ios builds of each): messages name this copy.
const { name: packageName } = require('./package.json');
// They register the same native module: an app has one package per platform.
const PACKAGES = ['', '-voting'].flatMap(variant => ['', '-android', '-ios']
  .map(platform => `@zcashlabs/zcash.js-native${variant}${platform}`));
const shipped = name => name.endsWith('-android') ? ['android'] : name.endsWith('-ios') ? ['ios'] : ['android', 'ios'];
const ANDROID_ABIS = 'arm64-v8a,x86_64';
const IOS_MINIMUM = [15, 1];
const ANDROID_API_MINIMUM = 24;
const PLATFORM_NAMES = { android: 'Android', ios: 'iOS' };

// The expo-build-properties options (`["expo-build-properties", { ios: ..., android: ... }]`),
// which prebuild applies over the app config's own fields.
function buildProperties(config) {
  let options = {};
  for (const plugin of config.plugins ?? []) {
    const [name, value] = Array.isArray(plugin) ? plugin : [plugin];
    if (name === 'expo-build-properties' && value) options = value;
  }
  return options;
}

// Expo apps set the iOS deployment target through expo-build-properties
// (`{ "ios": { "deploymentTarget": "15.1" } }`); without it, prebuild uses the Expo
// SDK's default, 15.1 or newer for every SDK that supports React Native 0.79 (Expo
// SDK 53 and newer).
function iosDeploymentTarget(config) {
  const target = buildProperties(config).ios?.deploymentTarget ?? config.ios?.deploymentTarget;
  return target == null ? undefined : String(target);
}

// Expo reads newArchEnabled per platform, then from the top level
// (`config.android?.newArchEnabled ?? config.newArchEnabled`), and expo-build-properties
// overrides both. Unset is the Expo SDK's default, the New Architecture.
function newArchEnabled(config, platform) {
  return buildProperties(config)[platform]?.newArchEnabled ?? config[platform]?.newArchEnabled ?? config.newArchEnabled;
}

// Like the iOS deployment target: expo-build-properties
// (`{ "android": { "minSdkVersion": 24 } }`) overrides the app config's
// `android.minSdkVersion`; without either, prebuild uses the Expo SDK's default.
function androidMinSdkVersion(config) {
  return buildProperties(config).android?.minSdkVersion ?? config.android?.minSdkVersion;
}

function installed(projectRoot) {
  return PACKAGES.filter(name => {
    try { return !!require.resolve(`${name}/package.json`, { paths: [projectRoot] }); }
    catch { return false; }
  });
}

module.exports = function withZakuraNative(config) {
  const present = installed(config._internal?.projectRoot ?? process.cwd());
  for (const platform of Object.keys(PLATFORM_NAMES)) {
    const both = present.filter(name => shipped(name).includes(platform));
    if (both.length > 1) {
      throw new Error(`The app installs both ${both.join(' and ')}, the same native module on ${PLATFORM_NAMES[platform]}. `
        + 'Keep one package per platform: @zcashlabs/zcash.js-native for the wallet or @zcashlabs/zcash.js-native-voting for '
        + 'the wallet with voting, or their -android and -ios builds.');
    }
  }
  // Apps that build only some platforms list them in `platforms`. Each check and mod is
  // for a platform this package ships: an -android build holds the app to nothing on iOS,
  // and an -ios build leaves the app's Android ABIs alone (#345).
  const platforms = Object.keys(PLATFORM_NAMES).filter(platform => shipped(packageName).includes(platform)
    && (!config.platforms || config.platforms.includes(platform)));
  const legacy = platforms.filter(platform => newArchEnabled(config, platform) === false);
  if (legacy.length) {
    throw new Error(`${packageName} requires the React Native New Architecture; the app turns it off on `
      + `${legacy.map(platform => PLATFORM_NAMES[platform]).join(' and ')} (newArchEnabled: false).`);
  }
  const target = platforms.includes('ios') ? iosDeploymentTarget(config) : undefined;
  if (target !== undefined) {
    const [major = Number.NaN, minor = 0] = target.trim().split('.').map(Number);
    if (!(major > IOS_MINIMUM[0] || (major === IOS_MINIMUM[0] && minor >= IOS_MINIMUM[1]))) {
      throw new Error(`${packageName} requires iOS 15.1 or newer; the app's iOS deployment target is ${target}.`);
    }
  }
  const minSdk = platforms.includes('android') ? androidMinSdkVersion(config) : undefined;
  if (minSdk != null && !(Number(minSdk) >= ANDROID_API_MINIMUM)) {
    throw new Error(`${packageName} requires Android API ${ANDROID_API_MINIMUM} or newer; the app's minSdkVersion is ${minSdk}.`);
  }
  if (!platforms.includes('android')) return config;
  return withGradleProperties(config, config => {
    const properties = config.modResults;
    const existing = properties.find(item => item.type === 'property' && item.key === 'reactNativeArchitectures');
    if (existing) {
      // The template default lists all four ABIs: keep only the supported ones.
      const kept = existing.value.split(',').map(abi => abi.trim()).filter(abi => ANDROID_ABIS.split(',').includes(abi));
      if (!kept.length) {
        throw new Error(`${packageName} ships only ${ANDROID_ABIS}; reactNativeArchitectures lists none of them.`);
      }
      existing.value = kept.join(',');
    } else {
      properties.push({ type: 'property', key: 'reactNativeArchitectures', value: ANDROID_ABIS });
    }
    return config;
  });
};
