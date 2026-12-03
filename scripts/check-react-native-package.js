// The guard the React Native packages run before `npm pack` and `npm publish`: the native
// files in the package are exactly the ones its native-build.json lists, by name and
// SHA-256, from one build of the committed bindings/ with every required platform, in
// the package's variant:
// - packages/react-native, @zcashlabs/zcash.js-native: the wallet build;
// - packages/react-native-voting, @zcashlabs/zcash.js-native-voting: the voting build, with
//   every other file copied unchanged from packages/react-native.
// Build either with scripts/build-react-native-package.js [--variant voting].
//
//   node scripts/check-react-native-package.js [--variant voting]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkCompanionPackages, nativeSource } from './build-native-wallet.js';

const root = resolve(import.meta.dirname, '..');
// Where each build-mobile output path lands in the package.
export const PLATFORMS = {
  android: { output: 'android/jniLibs/', package: 'android/src/main/jniLibs/' },
  ios: { output: 'ios/ZakuraNative.xcframework/', package: 'ios/ZakuraNative.xcframework/' },
};
const ANDROID_ABIS = ['arm64-v8a', 'x86_64'];
// The package each `build-mobile` variant is packed as; the library names are the same.
export const PACKAGES = { wallet: 'packages/react-native', voting: 'packages/react-native-voting' };
export const VARIANTS = Object.keys(PACKAGES);
// What scripts/build-react-native-package.js writes beside the native libraries.
const GENERATED = ['native-build.json', 'licenses'];

const files = (dir, base = dir) => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path, base) : [relative(base, path)];
});

/**
 * The package's own files (its `files` and LICENSE) without the native libraries and
 * what is generated with them: the files the voting build copies from the wallet's.
 */
export function packageSources(pkg) {
  const { files: entries } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  const native = Object.values(PLATFORMS).map(({ package: dir }) => dir);
  return ['LICENSE', ...entries.filter(entry => !GENERATED.includes(entry))]
    .flatMap(entry => !existsSync(join(pkg, entry)) ? []
      : statSync(join(pkg, entry)).isDirectory() ? files(join(pkg, entry), pkg) : [entry])
    .filter(path => !native.some(dir => `${path}/`.startsWith(dir)))
    .sort();
}

export function checkReactNativePackage({ base = root, variant = 'wallet', require = ['android', 'ios'] } = {}) {
  assert.ok(VARIANTS.includes(variant), `unknown variant ${variant}: use ${VARIANTS.join(' or ')}`);
  const dir = PACKAGES[variant];
  const pkg = join(base, dir);
  const hint = `build it with scripts/build-react-native-package.js${variant === 'wallet' ? '' : ` --variant ${variant}`}`;
  checkCompanionPackages(base);
  assert.ok(existsSync(join(pkg, 'native-build.json')), `${dir} has no native-build.json; ${hint}`);
  const receipt = JSON.parse(readFileSync(join(pkg, 'native-build.json'), 'utf8'));
  assert.equal(receipt.format, 'zakura-native-build/1', `${dir} receipt format`);
  assert.equal(receipt.revision, nativeSource({ root: base, requireClean: false }).revision,
    `${dir} holds native libraries from another bindings/ revision; ${hint}`);
  // The package's receipt and every output merged into it. Receipts from before the
  // voting variant carry none: those are wallet builds.
  for (const build of [receipt, ...receipt.builds ?? []]) {
    const built = build.variant ?? 'wallet';
    assert.equal(built, variant, `${dir} holds a ${built} build, but takes only the ${variant} build; ${hint}`
      + (built === 'voting' ? ' (voting builds are packed as packages/react-native-voting, with --variant voting)' : ''));
  }
  for (const platform of require) {
    assert.ok(receipt.targets?.includes(platform), `${dir} has no ${platform} build; ${hint}`);
  }
  const expected = new Map();
  for (const [name, hash] of Object.entries(receipt.artifacts ?? {})) {
    const platform = Object.values(PLATFORMS).find(({ output }) => name.startsWith(output));
    assert.ok(platform && !name.split('/').includes('..'), `unexpected native artifact ${name}`);
    expected.set(platform.package + name.slice(platform.output.length), hash);
  }
  const present = Object.values(PLATFORMS)
    .flatMap(({ package: path }) => existsSync(join(pkg, path)) ? files(join(pkg, path), pkg) : []);
  for (const path of present) assert.ok(expected.has(path), `${dir}/${path} is not in native-build.json; ${hint}`);
  for (const [path, hash] of expected) {
    assert.ok(existsSync(join(pkg, path)), `${dir}/${path} is missing; ${hint}`);
    assert.equal(createHash('sha256').update(readFileSync(join(pkg, path))).digest('hex'), hash, `${dir}/${path} checksum`);
  }
  if (receipt.targets?.includes('android')) {
    for (const abi of ANDROID_ABIS) {
      const library = `${PLATFORMS.android.package}${abi}/libzcashjs_bindings_native.so`;
      assert.ok(expected.has(library), `${dir} has no ${library}`);
    }
  }
  if (variant !== 'wallet') {
    // The voting build is the wallet package's code: every file as packages/react-native has it now.
    const wallet = join(base, PACKAGES.wallet);
    const sources = packageSources(wallet);
    assert.deepEqual(packageSources(pkg), sources, `${dir} does not hold packages/react-native's files; ${hint}`);
    for (const path of sources) {
      assert.ok(readFileSync(join(pkg, path)).equals(readFileSync(join(wallet, path))),
        `${dir}/${path} differs from packages/react-native/${path}; ${hint}`);
    }
  }
  return { ...receipt, variant };
}

/** An error as one line for the command line: its message's first line, or its code. */
export function oneLine(error) {
  return String(error?.message ?? error).split('\n')[0] || String(error?.code ?? error);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let name = '@zcashlabs/zcash.js-native';
  try {
    const { values: { variant } } = parseArgs({ options: { variant: { type: 'string', default: 'wallet' } } });
    if (variant === 'voting') name = '@zcashlabs/zcash.js-native-voting';
    const { revision, targets } = checkReactNativePackage({ variant });
    console.error(`${name}: packing the ${variant} build of bindings/ ${revision} (${targets.join(' + ')})`);
  } catch (error) {
    console.error(`${name} cannot be packed: ${oneLine(error)}`);
    process.exitCode = 1;
  }
}
