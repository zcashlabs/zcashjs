// The config plugin of whichever native package is installed: the wallet build's
// (`npm run setup`), or the voting build's, @zcashlabs/zcash.js-native-voting, which
// `npm run setup:voting` installs in its place under its own name (app.json names the first).
const installed = name => {
  try { require.resolve(`${name}/package.json`, { paths: [__dirname] }); return true; } catch { return false; }
};
const voting = installed('@zcashlabs/zcash.js-native-voting');

module.exports = ({ config }) => (voting ? {
  ...config,
  plugins: config.plugins.map(plugin => (plugin === '@zcashlabs/zcash.js-native' ? '@zcashlabs/zcash.js-native-voting' : plugin)),
} : config);
