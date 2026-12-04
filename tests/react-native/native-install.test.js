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

// packages/react-native/storage.js: noBackupDirectory() from the NativeZakuraStorage module.
const noBackupDirectory = createRequire(import.meta.url)(resolve(import.meta.dirname, '../../packages/react-native/storage.js'));

test('noBackupDirectory returns the native module\'s absolute path without a trailing slash', () => {
  const storage = path => () => ({ noBackupDirectory: () => path });
  assert.equal(noBackupDirectory(storage('/var/mobile/Containers/Data/Application/X/Library/Application Support/zcash.js')),
    '/var/mobile/Containers/Data/Application/X/Library/Application Support/zcash.js');
  assert.equal(noBackupDirectory(storage('/data/user/0/com.example/no_backup/zcash.js/')), '/data/user/0/com.example/no_backup/zcash.js');
  for (const path of ['', 'file:///data/user/0/com.example/no_backup/zcash.js', 'relative', undefined, null]) {
    assert.throws(() => noBackupDirectory(storage(path)), named(/returned no absolute no-backup directory/), String(path));
  }
});

test('an app built without the storage module is told to rebuild; native failures pass through', () => {
  assert.throws(() => noBackupDirectory(() => { throw new Error("TurboModuleRegistry.getEnforcing(...): 'NativeZakuraStorage' could not be found"); }),
    named(/^@zcashlabs\/zcash\.js-native: the storage module is not in the app; rebuild the app after installing @zcashlabs\/zcash\.js-native/));
  const failed = new Error('Cannot create the no-backup directory');
  assert.throws(() => noBackupDirectory(() => ({ noBackupDirectory() { throw failed; } })), error => error === failed);
});

// The SDK's React Native entry (dist/react-native/index.js) loads the app's native package
// with the banner scripts/build-react-native.js writes: only "not installed" is swallowed.
const { nativeRequireBanner } = await import('../../scripts/react-native-native-require.js');
const loadEntry = (require, names = ['@zcashlabs/zcash.js-native', '@zcashlabs/zcash.js-native-voting']) =>
  new Function('require', nativeRequireBanner(names).join('\n'))(require);
const missing = (message, code) => Object.assign(new Error(message), code ? { code } : {});

test('the SDK entry skips native packages that are not installed', () => {
  const loaded = [];
  // Metro (development, release), Node and Jest report a missing package their own way.
  for (const notFound of [name => missing(`Cannot find module '${name}'`), () => missing('Cannot find module'),
    // Metro 0.82 (Expo 53) in a release bundle and in development.
    () => missing('Requiring unknown module "582".'),
    () => missing('Requiring unknown module "582". If you are sure the module exists, try restarting Metro. You may also want to run `yarn` or `npm install`.'),
    name => missing(`Cannot find module '${name}'\nRequire stack:\n- /app/node_modules/@zcashlabs/zcash.js/dist/react-native/index.js`, 'MODULE_NOT_FOUND'),
    name => missing(`Cannot find module '${name}' from 'node_modules/@zcashlabs/zcash.js/dist/react-native/index.js'`, 'MODULE_NOT_FOUND')]) {
    loadEntry(name => {
      if (name === '@zcashlabs/zcash.js-native-voting') { loaded.push(name); return; }
      throw notFound(name);
    });
  }
  assert.deepEqual(loaded, Array(6).fill('@zcashlabs/zcash.js-native-voting'));
  // ES modules on Node have no require(): the simulated runs install the transport themselves.
  assert.doesNotThrow(() => loadEntry(undefined));
  // The entry loads every native package (each an optional dependency to Metro).
  assert.equal(nativeRequireBanner().filter(line => /^try \{ require\("@zcashlabs\/zcash\.js-native[-a-z]*"\); \}/.test(line)).length, 6);
});

test('the SDK entry rethrows what fails inside an installed native package', () => {
  const failing = error => name => { if (name === '@zcashlabs/zcash.js-native') throw error; throw missing(`Cannot find module '${name}'`); };
  for (const error of [
    // A file or dependency the installed package lacks: not the package itself.
    missing("Cannot find module './native-build.json'", 'MODULE_NOT_FOUND'),
    missing("Cannot find module 'react-native-url-polyfill'\nRequire stack:\n- /app/node_modules/@zcashlabs/zcash.js-native/url.js", 'MODULE_NOT_FOUND'),
    // Another package's name that merely starts with this one's.
    missing("Cannot find module '@zcashlabs/zcash.js-native-voting/install'"),
    // Jest without a transform for the package's ES modules; a JSI install that throws.
    new SyntaxError('Cannot use import statement outside a module'),
    Object.assign(new Error('@zcashlabs/zcash.js-native: native module installation failed'), { name: 'ZakuraNativeError' }),
    new TypeError("Cannot read property 'install' of null"),
  ]) {
    assert.throws(() => loadEntry(failing(error)), thrown => thrown === error, error.message);
  }
  // A ZakuraNativeError is thrown even when its message reads like a missing module.
  const named = Object.assign(new Error('Cannot find module'), { name: 'ZakuraNativeError' });
  assert.throws(() => loadEntry(failing(named)), thrown => thrown === named);
});
