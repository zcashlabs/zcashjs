// The config plugin of whichever native package is installed: the wallet build's
// (`npm run setup`), or the voting build's, @zcashlabs/zcash.js-native-voting, which
// `npm run setup:voting` installs in its place under its own name (app.json names the first).
const installed = name => {
  try { require.resolve(`${name}/package.json`, { paths: [__dirname] }); return true; } catch { return false; }
};
const voting = installed('@zcashlabs/zcash.js-native-voting');

const chosen = config => (voting ? {
  ...config,
  plugins: config.plugins.map(plugin => (plugin === '@zcashlabs/zcash.js-native' ? '@zcashlabs/zcash.js-native-voting' : plugin)),
} : config);

// The #455 P4 device qualification (qualification/README.md): only a build made with
// ZCASH_QUALIFICATION_CONTROL (the host runner's loopback URL, reached over `adb reverse`)
// shows the qualification screen, and only that build allows cleartext HTTP to it.
const control = process.env.ZCASH_QUALIFICATION_CONTROL;
if (control && !/^http:\/\/127\.0\.0\.1:\d+$/.test(control)) throw Error('ZCASH_QUALIFICATION_CONTROL must be http://127.0.0.1:<port>');
const qualified = config => (control ? {
  ...config,
  extra: { ...config.extra, qualification: { control } },
  plugins: config.plugins.map(plugin => (Array.isArray(plugin) && plugin[0] === 'expo-build-properties'
    ? [plugin[0], { ...plugin[1], android: { ...plugin[1].android, usesCleartextTraffic: true } }] : plugin)),
} : config);

module.exports = ({ config }) => qualified(chosen(config));
