// The guard the React Native packages run before `npm pack` and `npm publish`: the native
// files in the package are exactly the ones its native-build.json lists, by name and
// SHA-256, from one build of the committed bindings/ with every platform the package
// ships, in the package's variant, and stripped. Six packages, all assembled from
// packages/react-native by scripts/build-react-native-package.js:
//
//   variant  both platforms                     Android only             iOS only
//   wallet   @zcashlabs/zcash.js-native         -native-android          -native-ios
//   voting   @zcashlabs/zcash.js-native-voting  -native-voting-android   -native-voting-ios
//
// in packages/react-native[-voting][-android|-ios]. Only packages/react-native has
// committed sources; the others commit only their package.json and must hold its files
// unchanged.
//
//   node scripts/check-react-native-package.js [--variant voting] [--platform android|ios]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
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
// The `build-mobile` variants; their libraries have the same names.
export const VARIANTS = ['wallet', 'voting'];
// `all`, both platforms, or one of them.
export const PLATFORM_SETS = { all: ['android', 'ios'], android: ['android'], ios: ['ios'] };
// What scripts/build-react-native-package.js writes beside the native libraries.
const GENERATED = ['native-build.json', 'licenses'];

/** One native package: its directory, npm name, the platforms it ships and its guard's flags. */
export function nativePackage(variant = 'wallet', platform = 'all') {
  assert.ok(VARIANTS.includes(variant), `unknown variant ${variant}: use ${VARIANTS.join(' or ')}`);
  assert.ok(Object.hasOwn(PLATFORM_SETS, platform), `unknown platform ${platform}: use android or ios (or neither, for both)`);
  const suffix = `${variant === 'wallet' ? '' : `-${variant}`}${platform === 'all' ? '' : `-${platform}`}`;
  return { variant, platform, platforms: PLATFORM_SETS[platform], dir: `packages/react-native${suffix}`,
    name: `@zcashlabs/zcash.js-native${suffix}`,
    flags: `${variant === 'wallet' ? '' : ` --variant ${variant}`}${platform === 'all' ? '' : ` --platform ${platform}`}` };
}
/** Every native package; the first, packages/react-native, holds the sources. */
export const NATIVE_PACKAGES = VARIANTS.flatMap(variant => Object.keys(PLATFORM_SETS).map(platform => nativePackage(variant, platform)));

const files = (dir, base = dir) => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path, base) : [relative(base, path)];
});

/**
 * The package's own files (its `files` and LICENSE) without the native libraries and
 * what is generated with them: the files every other native package copies from
 * packages/react-native.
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

/**
 * Whether an ELF file still has a symbol table or debug sections (what llvm-strip
 * --strip-unneeded removes; the dynamic symbols the loader needs stay). Undefined when
 * the file is not a 64-bit little-endian ELF file.
 */
export function elfUnstripped(path) {
  const fd = openSync(path, 'r');
  try {
    const read = (offset, length) => {
      const buffer = Buffer.alloc(length);
      return readSync(fd, buffer, 0, length, offset) === length ? buffer : undefined;
    };
    const header = read(0, 64);
    if (!header || header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) return undefined;
    const offset = Number(header.readBigUInt64LE(0x28)), size = header.readUInt16LE(0x3a), count = header.readUInt16LE(0x3c);
    const sections = read(offset, size * count);
    if (!sections) return true;
    const section = index => ({ name: sections.readUInt32LE(index * size), type: sections.readUInt32LE(index * size + 4),
      offset: Number(sections.readBigUInt64LE(index * size + 0x18)), size: Number(sections.readBigUInt64LE(index * size + 0x20)) });
    const names = section(header.readUInt16LE(0x3e));
    const strings = read(names.offset, names.size) ?? Buffer.alloc(0);
    for (let index = 0; index < count; index++) {
      const { name, type } = section(index);
      const label = strings.toString('latin1', name, Math.max(name, strings.indexOf(0, name)));
      if (type === 2 /* SHT_SYMTAB */ || label.startsWith('.debug_')) return true;
    }
    return false;
  } finally { closeSync(fd); }
}

/**
 * Checks one native package (see the table above). `require` lists the platforms it must
 * ship (default: all of its own); `unstripped` accepts unstripped libraries, which only
 * scripts/build-react-native-package.js --no-strip asks for: the prepack guard never does.
 */
export function checkReactNativePackage({ base = root, variant = 'wallet', platform = 'all', require, unstripped = false } = {}) {
  const target = nativePackage(variant, platform);
  const { dir } = target;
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
      + (built === 'voting' ? ' (voting builds are packed as packages/react-native-voting*, with --variant voting)' : ''));
  }
  for (const name of require ?? target.platforms) {
    assert.ok(receipt.targets?.includes(name), `${dir} has no ${name} build; ${hint}`);
  }
  for (const name of receipt.targets ?? []) {
    assert.ok(target.platforms.includes(name), `${dir} ships only ${target.platforms.join(' and ')}, not ${name}; ${hint}`);
  }
  const expected = new Map();
  for (const [name, hash] of Object.entries(receipt.artifacts ?? {})) {
    const entry = Object.entries(PLATFORMS).find(([, { output }]) => name.startsWith(output));
    assert.ok(entry && !name.split('/').includes('..'), `unexpected native artifact ${name}`);
    assert.ok(target.platforms.includes(entry[0]), `${dir} ships only ${target.platforms.join(' and ')}, not ${name}; ${hint}`);
    expected.set(entry[1].package + name.slice(entry[1].output.length), hash);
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
  // Shipped stripped: the receipt names the strip command per platform, and no Android
  // library keeps its symbol table or debug sections.
  for (const name of unstripped ? [] : receipt.targets ?? []) {
    assert.ok(receipt.stripped?.[name], `${dir} holds unstripped ${name} libraries; ${hint} where a strip tool is available`);
    // Xcode's strip leaves Rust static archives that fail to link (duplicate symbols).
    assert.ok(name !== 'ios' || /^llvm-strip(\.exe)? --strip-debug$/.test(receipt.stripped[name]),
      `${dir} holds iOS archives stripped with \`${receipt.stripped[name]}\`, which breaks the app's link; repack with llvm-strip --strip-debug`);
  }
  for (const path of unstripped ? [] : expected.keys()) {
    if (path.endsWith('.so')) assert.notEqual(elfUnstripped(join(pkg, path)), true, `${dir}/${path} is not stripped; ${hint}`);
  }
  if (dir !== NATIVE_PACKAGES[0].dir) {
    // Every other package is packages/react-native's code: every file as it has it now.
    const source = join(base, NATIVE_PACKAGES[0].dir);
    const sources = packageSources(source);
    assert.deepEqual(packageSources(pkg), sources, `${dir} does not hold packages/react-native's files; ${hint}`);
    for (const path of sources) {
      assert.ok(readFileSync(join(pkg, path)).equals(readFileSync(join(source, path))),
        `${dir}/${path} differs from packages/react-native/${path}; ${hint}`);
    }
  }
  return { ...receipt, variant, platform };
}

/** An error as one line for the command line: its message's first line, or its code. */
export function oneLine(error) {
  return String(error?.message ?? error).split('\n')[0] || String(error?.code ?? error);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let name = NATIVE_PACKAGES[0].name;
  try {
    const { values: { variant, platform } } = parseArgs({ options: { variant: { type: 'string', default: 'wallet' },
      platform: { type: 'string', default: 'all' } } });
    ({ name } = nativePackage(variant, platform));
    const { revision, targets } = checkReactNativePackage({ variant, platform });
    console.error(`${name}: packing the ${variant} build of bindings/ ${revision} (${targets.join(' + ')})`);
  } catch (error) {
    console.error(`${name} cannot be packed: ${oneLine(error)}`);
    process.exitCode = 1;
  }
}
