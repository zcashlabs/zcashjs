// The guard packages/react-native runs before `npm pack` and `npm publish`: the native
// files in the package are exactly the ones its native-build.json lists, by name and
// SHA-256, from a wallet build of the committed bindings/ with every required platform.
// Build the package with scripts/build-react-native-package.js.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCompanionPackages, nativeSource } from './build-native-wallet.js';

const root = resolve(import.meta.dirname, '..');
// Where each build-mobile output path lands in the package.
export const PLATFORMS = {
  android: { output: 'android/jniLibs/', package: 'android/src/main/jniLibs/' },
  ios: { output: 'ios/ZakuraNative.xcframework/', package: 'ios/ZakuraNative.xcframework/' },
};
const ANDROID_ABIS = ['arm64-v8a', 'x86_64'];

export function checkReactNativePackage({ base = root, require = ['android', 'ios'] } = {}) {
  const pkg = join(base, 'packages/react-native');
  const hint = 'build it with scripts/build-react-native-package.js';
  checkCompanionPackages(base);
  assert.ok(existsSync(join(pkg, 'native-build.json')), `packages/react-native has no native-build.json; ${hint}`);
  const receipt = JSON.parse(readFileSync(join(pkg, 'native-build.json'), 'utf8'));
  assert.equal(receipt.format, 'zakura-native-build/1', 'packages/react-native receipt format');
  assert.equal(receipt.revision, nativeSource({ root: base, requireClean: false }).revision,
    `packages/react-native holds native libraries from another bindings/ revision; ${hint}`);
  assert.equal(receipt.variant ?? 'wallet', 'wallet', `packages/react-native holds a ${receipt.variant} build; ${hint}`);
  for (const platform of require) {
    assert.ok(receipt.targets?.includes(platform), `packages/react-native has no ${platform} build; ${hint}`);
  }
  const expected = new Map();
  for (const [name, hash] of Object.entries(receipt.artifacts ?? {})) {
    const platform = Object.values(PLATFORMS).find(({ output }) => name.startsWith(output));
    assert.ok(platform && !name.split('/').includes('..'), `unexpected native artifact ${name}`);
    expected.set(platform.package + name.slice(platform.output.length), hash);
  }
  const files = dir => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [relative(pkg, path)];
  });
  const present = Object.values(PLATFORMS).flatMap(({ package: dir }) => existsSync(join(pkg, dir)) ? files(join(pkg, dir)) : []);
  for (const path of present) assert.ok(expected.has(path), `packages/react-native/${path} is not in native-build.json; ${hint}`);
  for (const [path, hash] of expected) {
    assert.ok(existsSync(join(pkg, path)), `packages/react-native/${path} is missing; ${hint}`);
    assert.equal(createHash('sha256').update(readFileSync(join(pkg, path))).digest('hex'), hash, `packages/react-native/${path} checksum`);
  }
  if (receipt.targets?.includes('android')) {
    for (const abi of ANDROID_ABIS) {
      const library = `${PLATFORMS.android.package}${abi}/libzcashjs_bindings_native.so`;
      assert.ok(expected.has(library), `packages/react-native has no ${library}`);
    }
  }
  return receipt;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { checkReactNativePackage(); }
  catch (error) {
    console.error(`@zcashlabs/zcash.js-native cannot be packed: ${error.message}`);
    process.exitCode = 1;
  }
}
