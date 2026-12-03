// The SDK and native package are linked from this repository (file: dependencies), or in
// CI installed from their packed .tgz files (scripts/example-from-packs.js).
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const root = path.resolve(__dirname, '../..');
const config = getDefaultConfig(__dirname);
config.watchFolders = [root];
config.resolver.nodeModulesPaths = [path.resolve(__dirname, 'node_modules')];
config.resolver.unstable_enablePackageExports = true;
module.exports = config;
