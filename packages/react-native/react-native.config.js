// Autolinking for the pure C++ TurboModule on Android (iOS uses the podspec and
// codegenConfig.ios.modulesProvider). A package built for one platform
// (@zcashlabs/zcash.js-native-android or -native-ios, and their voting builds) links only
// there: on the other platform, where it has no library, it is not linked, so it can sit
// beside its counterpart.
const { existsSync } = require('node:fs');
const { join } = require('node:path');

const ships = path => existsSync(join(__dirname, path));

module.exports = {
  dependency: {
    platforms: {
      android: ships('android/src/main/jniLibs') ? {
        cxxModuleCMakeListsModuleName: 'react_codegen_zakura_native',
        cxxModuleCMakeListsPath: 'CMakeLists.txt',
        cxxModuleHeaderName: 'NativeZakura',
      } : null,
      ...(ships('ios/ZakuraNative.xcframework') ? {} : { ios: null }),
    },
  },
};
