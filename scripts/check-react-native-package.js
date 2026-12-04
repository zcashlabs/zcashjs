// The guard the React Native packages run before `npm pack` and `npm publish`: the native
// files in the package are exactly the ones its native-build.json lists, by name and
// SHA-256, from one build of the committed bindings/ with every platform the package
// ships, in the package's variant, and stripped, with iOS archives that export only the
// C ABI and hold no LLVM bitcode, and Android libraries that carry a GNU build-id. Six
// packages, all assembled from packages/react-native by
// scripts/build-react-native-package.js:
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

// What each package's README says about itself (#391): every other package's README is
// packages/react-native's with these lines for its own name, build and platforms.
const README_BUILDS = { wallet: 'the wallet build', voting: 'the voting build (wallets plus voting, for `@zcashlabs/zcash.js-voting`)' };
const README_PLATFORMS = { all: 'Android and iOS', android: 'Android only', ios: 'iOS only' };
const README_CORES = { all: 'an iOS XCFramework and Android libraries for `arm64-v8a` and `x86_64`',
  android: 'Android libraries for `arm64-v8a` and `x86_64`', ios: 'an iOS XCFramework' };
const readmeLines = ({ variant, platform, name }) => [
  `This is \`${name}\`, ${README_BUILDS[variant]} for ${README_PLATFORMS[platform]}.`,
  `It holds the prebuilt Rust core (${README_CORES[platform]})`,
  `"plugins": ["${name}"]`,
  `import { noBackupDirectory } from '${name}';`,
];

/** A native package's README.md: packages/react-native's (`text`), naming `target` instead. */
export function nativeReadme(text, target) {
  const lines = readmeLines(target);
  for (const [index, line] of readmeLines(NATIVE_PACKAGES[0]).entries()) {
    assert.equal(text.split(line).length, 2, `packages/react-native/README.md must hold \`${line}\` once, for the other packages' copies`);
    text = text.replace(line, () => lines[index]);
  }
  return text;
}

const files = (dir, base = dir) => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path, base) : [relative(base, path)];
});

/**
 * The package's own files (its `files`, or the `entries` given, and LICENSE) without the
 * native libraries and what is generated with them: the files every other native
 * package copies from packages/react-native (a package for one platform, only those its
 * own `files` name).
 */
export function packageSources(pkg, entries = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).files) {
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
 * The GNU build-id (NT_GNU_BUILD_ID) of a 64-bit little-endian ELF file, as lowercase hex:
 * what `readelf -n` prints, and what Play Console, Crashlytics and Sentry match a crashed
 * library to its symbol file by (#291). Null when the file has none, undefined when it
 * is not such an ELF file.
 */
export function elfBuildId(path) {
  const data = readFileSync(path);
  if (data.length < 64 || data.readUInt32BE(0) !== 0x7f454c46 || data[4] !== 2 || data[5] !== 1) return undefined;
  const offset = Number(data.readBigUInt64LE(0x28)), size = data.readUInt16LE(0x3a), count = data.readUInt16LE(0x3c);
  for (let index = 0; index < count; index++) {
    const header = offset + index * size;
    if (header + 0x28 > data.length) return null;
    if (data.readUInt32LE(header + 4) !== 7 /* SHT_NOTE */) continue;
    const start = Number(data.readBigUInt64LE(header + 0x18)), end = start + Number(data.readBigUInt64LE(header + 0x20));
    if (end > data.length) return null;
    for (let note = start; note + 12 <= end;) {
      const [names, descs, type] = [0, 4, 8].map(field => data.readUInt32LE(note + field));
      const desc = note + 12 + Math.ceil(names / 4) * 4;
      if (desc + descs > end) break;
      if (type === 3 && data.toString('latin1', note + 12, note + 12 + names) === 'GNU\0') {
        return data.toString('hex', desc, desc + descs);
      }
      note = desc + Math.ceil(descs / 4) * 4;
    }
  }
  return null;
}

// What the iOS archives may export: the C ABI of include/zakura_native.h (Mach-O names
// carry a leading underscore). Anything else, such as rusqlite's bundled SQLite, would
// clash with or be bound to an app's own copy; `cargo xtask build-mobile` prelinks each
// library so that only these stay global (#282).
export const IOS_EXPORTS = /^_zb_\w+$/;

/**
 * The global symbols a static archive of 64-bit Mach-O objects defines, in every
 * architecture of a universal file: what `nm -g --defined-only` lists, private externs
 * included (they still bind across objects when an app links the archive). Undefined
 * when the file is not such an archive.
 */
export function machoArchiveExports(path) {
  const archives = machoArchives(readFileSync(path));
  const symbols = new Set();
  for (const members of archives ?? []) {
    const objects = members.filter(({ data }) => machoKind(data) === 'macho');
    if (!objects.length || members.some(({ data }) => machoKind(data) === 'unsupported')) return undefined;
    for (const { data } of objects) {
      const found = machoExports(data);
      if (!found) return undefined;
      found.forEach(symbol => symbols.add(symbol));
    }
  }
  return archives && [...symbols].sort();
}

/**
 * The members of a static archive (of every architecture of a universal file) that carry
 * LLVM bitcode: a Mach-O object with an `__LLVM` segment or a `__bitcode` section (what
 * rustc embeds when Cargo skips LTO, #290), or a bare bitcode file. Xcode no longer
 * builds bitcode, so it is dead weight in an app's link. Undefined when the file is not a
 * static archive.
 */
export function machoArchiveBitcode(path) {
  const archives = machoArchives(readFileSync(path));
  if (!archives) return undefined;
  const found = archives.flat().filter(({ data }) => machoKind(data) === 'bitcode'
    || (machoKind(data) === 'macho' && machoBitcode(data))).map(({ name }) => name);
  return [...new Set(found)];
}

// One static archive per architecture (one for a thin file), as its members; undefined
// when the file is not a static archive or a universal file of them.
function machoArchives(data) {
  if (data.length < 8 || data.readUInt32BE(0) !== 0xcafebabe) {
    const members = archiveMembers(data);
    return members && [members];
  }
  const archives = [];
  for (let index = 0, count = data.readUInt32BE(4); index < count; index++) {
    const entry = 8 + index * 20;
    if (entry + 20 > data.length) return undefined;
    const offset = data.readUInt32BE(entry + 8), size = data.readUInt32BE(entry + 12);
    if (offset + size > data.length) return undefined;
    const members = archiveMembers(data.subarray(offset, offset + size));
    if (!members) return undefined;
    archives.push(members);
  }
  return archives.length ? archives : undefined;
}

function archiveMembers(data) {
  if (data.toString('latin1', 0, 8) !== '!<arch>\n') return undefined;
  const members = [];
  for (let offset = 8; offset + 60 <= data.length;) {
    let name = data.toString('latin1', offset, offset + 16).trimEnd();
    const size = Number(data.toString('latin1', offset + 48, offset + 58).trim());
    if (!Number.isSafeInteger(size) || offset + 60 + size > data.length) return undefined;
    let member = data.subarray(offset + 60, offset + 60 + size);
    if (name.startsWith('#1/')) { // A BSD long name precedes the data.
      const length = Number(name.slice(3));
      name = member.toString('latin1', 0, length).replace(/\0+$/, '');
      member = member.subarray(length);
    }
    members.push({ name, data: member });
    offset += 60 + size + (size % 2);
  }
  return members;
}

// What an archive member is: a 64-bit little-endian Mach-O object, another Mach-O
// (32-bit or big-endian: no Apple target this package builds), LLVM bitcode, or other.
function machoKind(member) {
  const magic = member.length >= 4 ? member.readUInt32LE(0) : 0;
  if (magic === 0xfeedfacf) return 'macho';
  if ([0xfeedface, 0xcefaedfe, 0xcffaedfe].includes(magic)) return 'unsupported';
  if (magic === 0xdec04342 /* BC 0xC0DE */ || magic === 0x0b17c0de /* the bitcode wrapper */) return 'bitcode';
  return 'other';
}

// Whether a 64-bit Mach-O object has an __LLVM segment or a __bitcode section. A
// relocatable object puts every section in one unnamed segment, so sections are checked
// by their own segment name too.
function machoBitcode(object) {
  const name = offset => object.toString('latin1', offset, offset + 16).replace(/\0.*$/s, '');
  for (let index = 0, command = 32, count = object.length >= 32 ? object.readUInt32LE(16) : 0; index < count; index++) {
    if (command + 8 > object.length) return false;
    const type = object.readUInt32LE(command), size = object.readUInt32LE(command + 4);
    if (size < 8) return false;
    if (type === 0x19 /* LC_SEGMENT_64 */ && command + 72 <= object.length) {
      if (name(command + 8) === '__LLVM') return true;
      for (let section = 0, sections = object.readUInt32LE(command + 64); section < sections; section++) {
        const at = command + 72 + section * 80;
        if (at + 80 > object.length) break;
        if (name(at) === '__bitcode' || name(at + 16) === '__LLVM') return true;
      }
    }
    command += size;
  }
  return false;
}

function machoExports(object) {
  if (object.length < 32) return undefined;
  const symbols = [];
  for (let index = 0, command = 32, count = object.readUInt32LE(16); index < count; index++) {
    if (command + 8 > object.length) return undefined;
    const type = object.readUInt32LE(command), size = object.readUInt32LE(command + 4);
    if (size < 8) return undefined;
    if (type === 0x2 /* LC_SYMTAB */) {
      if (command + 24 > object.length) return undefined;
      const [symoff, nsyms, stroff, strsize] = [8, 12, 16, 20].map(field => object.readUInt32LE(command + field));
      if (symoff + nsyms * 16 > object.length || stroff + strsize > object.length) return undefined;
      for (let symbol = 0; symbol < nsyms; symbol++) {
        const entry = symoff + symbol * 16, flags = object[entry + 4];
        // Global (N_EXT), not a debug entry (N_STAB), and defined: in a section, absolute
        // or indirect, or a common symbol (undefined with a size).
        if ((flags & 0xe0) || !(flags & 0x01)) continue;
        if (!(flags & 0x0e) && object.readBigUInt64LE(entry + 8) === 0n) continue;
        const start = stroff + object.readUInt32LE(entry), end = object.indexOf(0, start);
        symbols.push(object.toString('latin1', start, end < 0 || end > stroff + strsize ? stroff + strsize : end));
      }
    }
    command += size;
  }
  return symbols;
}

// Apple's required-reason API categories and the reasons each accepts
// (https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype).
export const PRIVACY_REASONS = {
  NSPrivacyAccessedAPICategoryFileTimestamp: ['DDA9.1', 'C617.1', '3B52.1', '0A2A.1'],
  NSPrivacyAccessedAPICategorySystemBootTime: ['35F9.1', '8FFB.1', '3D61.1'],
  NSPrivacyAccessedAPICategoryDiskSpace: ['85F4.1', 'E174.1', '7D9E.1', 'B728.1'],
  NSPrivacyAccessedAPICategoryActiveKeyboards: ['3EC4.1', '54BD.1'],
  NSPrivacyAccessedAPICategoryUserDefaults: ['CA92.1', '1C8F.1', 'C56D.1', 'AC6B.1'],
};
// The categories the iOS library uses (#289), all through its bundled SQLite: stat, fstat
// and lstat (FileTimestamp) on the wallet database and its journals, and statfs and
// fstatfs (DiskSpace), which SQLite calls to read the database volume's file system type
// and read-only flag before it writes there. Nothing else in the library or its
// Objective-C++ glue calls a required-reason API.
export const PRIVACY_CATEGORIES = ['NSPrivacyAccessedAPICategoryFileTimestamp', 'NSPrivacyAccessedAPICategoryDiskSpace'];
export const PRIVACY_MANIFEST = 'ios/PrivacyInfo.xcprivacy';

/**
 * An XML property list's value: dict, array, string, integer, real, true and false.
 * Throws on anything else or on malformed XML, so a manifest Xcode would not read is
 * refused here.
 */
export function parsePlist(text) {
  const body = text.replace(/^﻿?<\?xml[^>]*\?>\s*/, '').replace(/^<!DOCTYPE plist[^>]*>\s*/, '');
  const tokens = body.replace(/<!--[\s\S]*?-->/g, '').match(/<[^>]+>|[^<]+/g) ?? [];
  let index = 0;
  const unescape = value => value.replace(/&(lt|gt|amp|quot|apos);/g, (_, name) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" })[name]);
  const next = () => {
    while (index < tokens.length && !tokens[index].startsWith('<') && !tokens[index].trim()) index++;
    return tokens[index++];
  };
  const inner = tag => {
    let value = '';
    if (!tokens[index]?.startsWith('<')) value = unescape(tokens[index++]);
    assert.equal(tokens[index++], `</${tag}>`, `unterminated <${tag}>`);
    return value;
  };
  const value = tag => {
    assert.ok(tag, 'unexpected end of the property list');
    if (tag === '<true/>') return true;
    if (tag === '<false/>') return false;
    if (tag === '<array/>') return [];
    if (tag === '<dict/>') return {};
    if (tag === '<string/>') return '';
    if (tag === '<string>') return inner('string');
    if (tag === '<integer>' || tag === '<real>') {
      const number = Number(inner(tag.slice(1, -1)));
      assert.ok(Number.isFinite(number), `not a number in ${tag}`);
      return number;
    }
    if (tag === '<array>') {
      const items = [];
      for (let item = next(); item !== '</array>'; item = next()) items.push(value(item));
      return items;
    }
    if (tag === '<dict>') {
      const entries = {};
      for (let key = next(); key !== '</dict>'; key = next()) {
        assert.equal(key, '<key>', `expected <key> in <dict>, found ${key}`);
        const name = inner('key');
        assert.ok(!Object.hasOwn(entries, name), `duplicate key ${name}`);
        entries[name] = value(next());
      }
      return entries;
    }
    throw new Error(`unsupported property list element ${tag}`);
  };
  assert.match(next() ?? '', /^<plist( version="1\.0")?>$/, 'not an XML property list');
  const result = value(next());
  assert.equal(next(), '</plist>', 'one value in <plist>');
  assert.equal(next(), undefined, 'content after </plist>');
  return result;
}

/**
 * Checks an iOS package's privacy manifest (#289): a property list that declares no
 * tracking and no collected data, and a valid reason for each required-reason API
 * category the library uses (and only valid reasons), shipped by the podspec as a
 * resource bundle.
 */
export function checkPrivacyManifest(pkg, label = pkg) {
  const path = join(pkg, PRIVACY_MANIFEST);
  assert.ok(existsSync(path), `${label} has no ${PRIVACY_MANIFEST}, which App Store review requires of an iOS library that calls required-reason APIs`);
  let manifest;
  try { manifest = parsePlist(readFileSync(path, 'utf8')); }
  catch (error) { throw new Error(`${label}/${PRIVACY_MANIFEST} is not a valid property list: ${error.message}`); }
  const where = `${label}/${PRIVACY_MANIFEST}`;
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), `${where} is not a dictionary`);
  assert.equal(manifest.NSPrivacyTracking, false, `${where}: NSPrivacyTracking must be false`);
  assert.deepEqual(manifest.NSPrivacyTrackingDomains, [], `${where}: NSPrivacyTrackingDomains must be empty`);
  assert.deepEqual(manifest.NSPrivacyCollectedDataTypes, [], `${where}: NSPrivacyCollectedDataTypes must be empty`);
  const types = manifest.NSPrivacyAccessedAPITypes;
  assert.ok(Array.isArray(types), `${where}: no NSPrivacyAccessedAPITypes array`);
  const declared = new Set();
  for (const entry of types) {
    const category = entry?.NSPrivacyAccessedAPIType, reasons = entry?.NSPrivacyAccessedAPITypeReasons;
    assert.ok(Object.hasOwn(PRIVACY_REASONS, category), `${where}: unknown required-reason API category ${category}`);
    assert.ok(!declared.has(category), `${where}: ${category} is declared twice`);
    declared.add(category);
    assert.ok(Array.isArray(reasons) && reasons.length, `${where}: ${category} has no reasons`);
    for (const reason of reasons) {
      assert.ok(PRIVACY_REASONS[category].includes(reason), `${where}: ${reason} is not a reason for ${category}`);
    }
  }
  for (const category of PRIVACY_CATEGORIES) assert.ok(declared.has(category), `${where} does not declare ${category}`);
  const podspec = readFileSync(join(pkg, 'ZakuraNative.podspec'), 'utf8');
  assert.match(podspec, /^\s*s\.resource_bundles\s*=\s*\{\s*"ZakuraNativePrivacy"\s*=>\s*\["ios\/PrivacyInfo\.xcprivacy"\]\s*\}/m,
    `${label}/ZakuraNative.podspec does not ship ${PRIVACY_MANIFEST} as the ZakuraNativePrivacy resource bundle`);
  return manifest;
}

// The notices a native package ships in licenses/ (#292): those of what its native
// library contains, from the repository's licenses/, and a README of its own. Not the
// SDK's npm dependencies (NPM.txt), the nightly toolchain of the WebAssembly threads
// build, or the Sapling parameters, which the native packages do not include.
export const NATIVE_NOTICES = ['CODECS.txt', 'NATIVE.txt', 'PLATFORM.txt', 'RUST-STABLE.html', 'native-sources.json'];
export const NATIVE_NOTICES_README = `# Third-party notices

This package's own code (JavaScript, C++, Objective-C++, Java and the Rust bindings) is
under the MIT license in ../LICENSE. Its native library, libzcashjs_bindings_native
(built from bindings/ in https://github.com/zcashlabs/zcashjs), contains third-party code
that keeps its own grants and conditions:

- NATIVE.txt and native-sources.json: the Rust crates, with their versions, the license
  selected where a crate offers a choice, and their license texts. The inventory is
  conservative: it also lists crates used only to build.
- RUST-STABLE.html: the Rust standard library and its third-party attributions.
- CODECS.txt: the vendored lightwalletd protocol and its codec dependencies. Its
  WebAssembly binding and bundler helper notices apply to the SDK's WebAssembly build,
  not to this package.
- PLATFORM.txt: SQLite's public-domain dedication (SQLite is compiled into the library)
  and the LLVM runtime notices (compiler-rt, libunwind). Its WASI notices apply to the
  SDK's WebAssembly build, not to this package.

The package's \`license\` field is the SPDX expression of all of these.
`;

/** Checks a native package's licenses/ (see NATIVE_NOTICES) against the repository's. */
export function checkNotices(base, pkg, label = pkg) {
  const dir = join(pkg, 'licenses');
  assert.ok(existsSync(dir), `${label} has no licenses/`);
  assert.deepEqual(files(dir).sort(), [...NATIVE_NOTICES, 'README.md'].sort(),
    `${label}/licenses must hold exactly ${NATIVE_NOTICES.join(', ')} and README.md`);
  for (const name of NATIVE_NOTICES) {
    assert.ok(readFileSync(join(dir, name)).equals(readFileSync(join(base, 'licenses', name))),
      `${label}/licenses/${name} differs from the repository's licenses/${name}`);
  }
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), NATIVE_NOTICES_README, `${label}/licenses/README.md`);
}

/**
 * Checks one native package (see the table above). `require` lists the platforms it must
 * ship (default: all of its own); `unstripped` accepts unstripped libraries, which only
 * scripts/build-react-native-package.js --no-strip asks for: the prepack guard never does.
 * `package` is where the package is, when not in `base` (build-react-native-package.js
 * --out); `base` is the checkout it is checked against.
 */
export function checkReactNativePackage({ base = root, variant = 'wallet', platform = 'all', require, unstripped = false,
  package: at } = {}) {
  const target = nativePackage(variant, platform);
  const pkg = at === undefined ? join(base, target.dir) : resolve(at);
  // Messages name the package by its directory in the checkout, or by where it is.
  const dir = pkg === join(base, target.dir) ? target.dir : pkg;
  const hint = `build it with scripts/build-react-native-package.js${variant === 'wallet' ? '' : ` --variant ${variant}`}`;
  checkCompanionPackages(base);
  if (pkg !== join(base, target.dir)) {
    assert.ok(readFileSync(join(pkg, 'package.json')).equals(readFileSync(join(base, target.dir, 'package.json'))),
      `${dir}/package.json differs from ${target.dir}/package.json; ${hint}`);
  }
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
  // An iOS-capable package carries the library's privacy manifest (#289).
  if (target.platforms.includes('ios')) checkPrivacyManifest(pkg, dir);
  checkNotices(base, pkg, dir);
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
  // The iOS archives export the C ABI and nothing else (#282).
  for (const path of [...expected.keys()].filter(path => path.startsWith(PLATFORMS.ios.package) && path.endsWith('.a'))) {
    const exports = machoArchiveExports(join(pkg, path));
    assert.ok(exports, `${dir}/${path} is not a static archive of 64-bit Mach-O objects; ${hint}`);
    const leaked = exports.filter(symbol => !IOS_EXPORTS.test(symbol));
    assert.ok(!leaked.length, `${dir}/${path} exports ${leaked.length} symbols outside the C ABI (_zb_*), such as `
      + `${leaked.slice(0, 3).join(', ')}, which clash with an app's own copies (such as its SQLite); ${hint} from a build-mobile that prelinks the iOS libraries`);
    assert.ok(exports.includes('_zb_abi_version'), `${dir}/${path} does not export the C ABI (_zb_abi_version); ${hint}`);
    // Machine code only: bitcode is what rustc leaves when Cargo skips LTO (#290).
    const bitcode = machoArchiveBitcode(join(pkg, path));
    assert.ok(!bitcode.length, `${dir}/${path} holds LLVM bitcode (__LLVM/__bitcode) in ${bitcode.length} objects, such as `
      + `${bitcode.slice(0, 3).join(', ')}; ${hint} from a build-mobile that builds the iOS libraries with LTO`);
  }
  // Each Android library has a GNU build-id, so crash reports can be matched to its symbol
  // file, and it is the build-id of the symbol file the receipt names for its ABI (#291).
  for (const path of [...expected.keys()].filter(path => path.startsWith(PLATFORMS.android.package) && path.endsWith('.so'))) {
    const id = elfBuildId(join(pkg, path));
    if (id === undefined) continue; // Not a 64-bit ELF file: no build-id to check.
    assert.ok(id, `${dir}/${path} has no GNU build-id, so its native crashes cannot be symbolicated; ${hint} from a build-mobile that links with --build-id`);
    const symbol = receipt.symbols?.[`symbols/android/${path.slice(PLATFORMS.android.package.length)}`];
    if (symbol) assert.equal(id, symbol.buildId, `${dir}/${path} is not the library of the symbol file its receipt names; ${hint}`);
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
  const source = join(base, NATIVE_PACKAGES[0].dir);
  if (pkg !== source) {
    // Every other package is packages/react-native's code: every file as it has it now.
    // A package for one platform: only the files its `files` name (no other platform's glue).
    const sources = packageSources(source, JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).files);
    assert.deepEqual(packageSources(pkg), sources, `${dir} does not hold packages/react-native's files; ${hint}`);
    for (const path of sources) {
      // The README names the package it is in (#391); every other file is the same.
      const expected = path === 'README.md' ? Buffer.from(nativeReadme(readFileSync(join(source, path), 'utf8'), target))
        : readFileSync(join(source, path));
      assert.ok(readFileSync(join(pkg, path)).equals(expected), `${dir}/${path} differs from packages/react-native/${path}; ${hint}`);
    }
  } else {
    nativeReadme(readFileSync(join(pkg, 'README.md'), 'utf8'), target);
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
    // npm runs the prepack in the package being packed: that package, even when
    // build-react-native-package.js --out wrote it outside packages/ (#391).
    const here = join(process.cwd(), 'package.json');
    const own = existsSync(here) && JSON.parse(readFileSync(here, 'utf8')).name === name;
    const { revision, targets } = checkReactNativePackage({ variant, platform, ...(own ? { package: process.cwd() } : {}) });
    console.error(`${name}: packing the ${variant} build of bindings/ ${revision} (${targets.join(' + ')})`);
  } catch (error) {
    console.error(`${name} cannot be packed: ${oneLine(error)}`);
    process.exitCode = 1;
  }
}
