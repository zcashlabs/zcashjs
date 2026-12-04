import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkCompanionPackages, verifyMobileBuild } from '../../scripts/build-native-wallet.js';
import { buildReactNativePackage as build, stripCommands, systemStrip } from '../../scripts/build-react-native-package.js';
import { buildVotingPackage, checkVotingEnginePackage } from '../../scripts/build-voting-package.js';
import { NATIVE_NOTICES, NATIVE_NOTICES_README, NATIVE_PACKAGES, checkPrivacyManifest, checkReactNativePackage, elfBuildId, elfUnstripped, machoArchiveBitcode, machoArchiveExports, nativePackage, nativeReadme, parsePlist }
  from '../../scripts/check-react-native-package.js';

const root = resolve(import.meta.dirname, '../..');
const manifest = path => JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));
const companions = ['.', ...NATIVE_PACKAGES.map(({ dir }) => dir), 'packages/voting', 'packages/voting-engine', 'packages/sapling-params'];
const sha = data => createHash('sha256').update(data).digest('hex');
// A stand-in strip command: the synthetic libraries' text is "stripped" to upper case
// (in an iOS archive, its text member's).
const fakeStrip = (platform, path) => {
  writeFileSync(path, readFileSync(path, 'latin1').replace(/[a-z0-9_ ]+(?=$|\n\n)/, text => text.toUpperCase()), 'latin1');
  return platform === 'ios' ? 'llvm-strip --strip-debug' : `fake-strip ${platform}`;
};
// A static archive of one arm64 Mach-O object that defines the global `symbols` and the
// `local` ones, with one segment of `sections` ([segment, section] names), and a text
// member: a stand-in for an iOS library.
const SYMBOLS = ['_zb_abi_version', '_zb_call'];
function iosArchive(text, symbols = SYMBOLS, local = [], sections = [['__TEXT', '__text']]) {
  const all = [...symbols, ...local];
  const strings = Buffer.from(`\0${all.join('\0')}\0`, 'latin1');
  const segment = 72 + sections.length * 80, table = 32 + 24 + segment;
  const object = Buffer.alloc(table + all.length * 16 + strings.length);
  [0xfeedfacf, 0x0100000c, 0, 1, 2, 24 + segment, 0, 0].forEach((value, index) => object.writeUInt32LE(value, index * 4));
  [0x2, 24, table, all.length, table + all.length * 16, strings.length].forEach((value, index) => object.writeUInt32LE(value, 32 + index * 4));
  // LC_SEGMENT_64: one unnamed segment, as in a relocatable object.
  object.writeUInt32LE(0x19, 56);
  object.writeUInt32LE(segment, 60);
  object.writeUInt32LE(sections.length, 56 + 64);
  sections.forEach(([segname, sectname], index) => {
    object.write(sectname, 56 + 72 + index * 80, 'latin1');
    object.write(segname, 56 + 72 + index * 80 + 16, 'latin1');
  });
  let name = 1;
  all.forEach((symbol, index) => {
    object.writeUInt32LE(name, table + index * 16);
    object[table + index * 16 + 4] = index < symbols.length ? 0x0f : 0x0e; // N_SECT, with N_EXT if global
    object[table + index * 16 + 5] = 1;
    name += symbol.length + 1;
  });
  strings.copy(object, table + all.length * 16);
  return Buffer.concat([Buffer.from('!<arch>\n'), archiveMember('native.o', object), archiveMember('note.txt', Buffer.from(`${text}\n\n`))]);
}
function archiveMember(label, data) {
  return Buffer.concat([Buffer.from(`${label.padEnd(16)}${'0'.padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}`
    + `${'644'.padEnd(8)}${String(data.length).padEnd(10)}\`\n`, 'latin1'), data, Buffer.alloc(data.length % 2, '\n')]);
}
const buildReactNativePackage = options => build({ strip: fakeStrip, ...options });

test('a companion peer pin on another SDK version is refused', () => {
  const copy = mkdtempSync(join(tmpdir(), 'zcash-companions-'));
  try {
    const write = (path, value) => writeFileSync(join(copy, path, 'package.json'), JSON.stringify(value));
    for (const path of companions) {
      mkdirSync(join(copy, path), { recursive: true });
      write(path, manifest(path));
    }
    assert.equal(checkCompanionPackages(copy), manifest('.').version);
    const refused = (path, change, pattern) => {
      const changed = structuredClone(manifest(path));
      change(changed);
      write(path, changed);
      assert.throws(() => checkCompanionPackages(copy), pattern);
      write(path, manifest(path));
    };
    // The SDK's React Native build loads either native package: optional peers at its version.
    refused('.', sdk => { sdk.peerDependencies['@zcashlabs/zcash.js-native-voting'] = '0.0.0'; },
      /the SDK's peer pin on @zcashlabs\/zcash.js-native-voting/);
    refused('.', sdk => { delete sdk.peerDependenciesMeta['@zcashlabs/zcash.js-native']; },
      /the SDK's peer on @zcashlabs\/zcash.js-native must be optional/);
    refused('packages/voting', voting => { voting.peerDependencies['@zcashlabs/zcash.js-native-voting'] = '0.0.0'; },
      /packages\/voting peer pin on @zcashlabs\/zcash.js-native-voting/);
    refused('packages/sapling-params', params => { params.version = '0.0.0'; }, /packages\/sapling-params version/);
    refused('packages/sapling-params', params => { params.peerDependencies['@zcashlabs/zcash.js'] = '0.0.0'; },
      /packages\/sapling-params peer pin on @zcashlabs\/zcash.js/);
    refused('packages/react-native-voting', native => { native.version = '0.0.0'; }, /packages\/react-native-voting version/);
    refused('packages/react-native-voting', native => { native.peerDependencies['@zcashlabs/zcash.js'] = '0.0.0'; },
      /packages\/react-native-voting peer pin on @zcashlabs\/zcash.js/);
    refused('packages/react-native-voting', native => { native.publishConfig.tag = 'latest'; }, /react-native-voting publishConfig/);
    // The voting build is the same package but for its name: files, codegen, peers and prepack.
    refused('packages/react-native-voting', native => { native.files.pop(); }, /must match packages\/react-native/);
    refused('packages/react-native-voting', native => { native.codegenConfig.name = 'Other'; }, /must match packages\/react-native/);
    refused('packages/react-native-voting', native => { native.scripts.prepack = 'true'; }, /react-native-voting prepack/);
    // So are the -android and -ios builds of each, which also pin the SDK and are its optional peers.
    refused('packages/react-native-ios', native => { native.scripts.prepack += ' --platform android'; }, /react-native-ios prepack/);
    refused('packages/react-native-voting-android', native => { native.name = '@zcashlabs/zcash.js-native-android'; },
      /react-native-voting-android name/);
    refused('packages/react-native-android', native => { native.peerDependencies['react-native'] = '>=0.78.0'; },
      /react-native-android\/package.json must match packages\/react-native for android only/);
    // A package for one platform has only that platform's codegen and glue (#292).
    for (const [path, platform, other] of [['packages/react-native-android', 'android', 'ios'], ['packages/react-native-voting-ios', 'ios', 'android']]) {
      assert.deepEqual(Object.keys(manifest(path).codegenConfig).filter(key => ['android', 'ios'].includes(key)), [platform]);
      assert.deepEqual(manifest(path).codegenConfig[platform], manifest('packages/react-native').codegenConfig[platform]);
      refused(path, native => { native.codegenConfig[other] = manifest('packages/react-native').codegenConfig[other]; },
        new RegExp(`${path}/package.json must match packages/react-native for ${platform} only`));
      refused(path, native => { native.files = manifest('packages/react-native').files; }, /must match packages\/react-native for/);
    }
    assert.ok(!manifest('packages/react-native-android').files.includes('ios'));
    assert.ok(!manifest('packages/react-native-ios').files.some(entry => entry.startsWith('android')));
    refused('.', sdk => { delete sdk.peerDependencies['@zcashlabs/zcash.js-native-voting-ios']; },
      /the SDK's peer pin on @zcashlabs\/zcash.js-native-voting-ios/);
    refused('packages/voting', voting => { delete voting.peerDependenciesMeta['@zcashlabs/zcash.js-native-voting-android']; },
      /packages\/voting's peer on @zcashlabs\/zcash.js-native-voting-android must be optional/);
    // The voting engine for Node and browsers: its own package, an exact dependency (#391).
    refused('packages/voting', voting => { voting.dependencies['@zcashlabs/zcash.js-voting-engine'] = '^1.0.0-rc.2'; },
      /packages\/voting depends on exactly @zcashlabs\/zcash.js-voting-engine/);
    refused('packages/voting', voting => { delete voting.dependencies; },
      /packages\/voting depends on exactly @zcashlabs\/zcash.js-voting-engine/);
    refused('packages/voting-engine', engine => { engine.version = '0.0.0'; }, /packages\/voting-engine version/);
    refused('packages/voting-engine', engine => { engine.name = '@zcashlabs/zcash.js-voting'; }, /packages\/voting-engine name/);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test('a mobile build is checked for its variant, revision and artifacts', () => {
  const output = mkdtempSync(join(tmpdir(), 'zcash-mobile-build-'));
  try {
    const revision = 'a'.repeat(40);
    const bytes = Buffer.from('synthetic engine');
    mkdirSync(join(output, 'wasi'));
    writeFileSync(join(output, 'wasi/engine.wasm'), bytes);
    const receipt = { format: 'zakura-native-build/1', abiVersion: 1, revision, variant: 'voting',
      artifacts: { 'wasi/engine.wasm': createHash('sha256').update(bytes).digest('hex') } };
    const write = changes => writeFileSync(join(output, 'native-build.json'), JSON.stringify({ ...receipt, ...changes }));
    write({});
    assert.equal(verifyMobileBuild(output, { revision, variant: 'voting' }).variant, 'voting');
    assert.throws(() => verifyMobileBuild(output, { revision, variant: 'wallet' }), /variant/);
    assert.throws(() => verifyMobileBuild(output, { revision: 'b'.repeat(40), variant: 'voting' }), /revision/);
    // A receipt without a variant predates the voting build: a wallet build.
    write({ variant: undefined });
    assert.throws(() => verifyMobileBuild(output, { revision, variant: 'voting' }), /variant/);
    assert.doesNotThrow(() => verifyMobileBuild(output, { revision, variant: 'wallet' }));
    write({ artifacts: { 'wasi/engine.wasm': '0'.repeat(64) } });
    assert.throws(() => verifyMobileBuild(output, { revision, variant: 'voting' }), /checksum/);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test('the companion packages carry the SDK license', () => {
  const license = readFileSync(join(root, 'LICENSE'), 'utf8');
  for (const path of ['packages/react-native', 'packages/voting', 'packages/voting-engine', 'packages/sapling-params']) {
    assert.equal(readFileSync(join(root, path, 'LICENSE'), 'utf8'), license, path);
  }
  // The voting package ships only its own JavaScript since the engine moved out (#391).
  assert.equal(manifest('packages/voting').license, 'MIT');
});

test('the native packages\' license field names every license their native library carries (#292)', () => {
  // The project's MIT, each crate's selected license in the native inventory, SQLite's
  // public-domain blessing and the LLVM runtime's license (licenses/PLATFORM.txt).
  const { packages } = JSON.parse(readFileSync(join(root, 'licenses/native-sources.json'), 'utf8'));
  const ids = new Set(['MIT', ...packages.flatMap(({ selectedLicense }) => selectedLicense.split(' AND ')), 'blessing',
    'Apache-2.0 WITH LLVM-exception']);
  const license = manifest('packages/react-native').license;
  assert.deepEqual(new Set(license.split(' AND ')), ids);
  assert.ok(!/\bOR\b|[()]/.test(license), 'one conjunctive SPDX expression');
  // Every native package has the same field (checkCompanionPackages); the podspec reads it.
  for (const { dir } of NATIVE_PACKAGES) assert.equal(manifest(dir).license, license, dir);
  // engine.wasm is the same native engine (the voting build, for WASI): the same field (#391).
  assert.equal(manifest('packages/voting-engine').license, license);
  assert.match(readFileSync(join(root, 'packages/react-native/ZakuraNative.podspec'), 'utf8'), /s\.license\s*=\s*package\["license"\]/);
});

// A checkout with committed bindings/, an SDK built from it, packages/react-native's
// committed files, and synthetic `build-mobile` outputs (android and ios, as two
// machines would make them) in either variant.
function packagingFixture() {
  const base = mkdtempSync(join(tmpdir(), 'zcash-rn-package-'));
  const write = (path, data) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), data);
  };
  for (const path of companions) write(join(path, 'package.json'), readFileSync(join(root, path, 'package.json')));
  for (const name of ['index.js', 'index.d.ts', 'README.md', 'LICENSE']) {
    write(join('packages/voting-engine', name), readFileSync(join(root, 'packages/voting-engine', name)));
  }
  const tracked = execFileSync('git', ['-C', root, 'ls-files', 'packages/react-native'], { encoding: 'utf8' }).trim().split('\n');
  for (const path of tracked) write(path, readFileSync(join(root, path)));
  write('bindings/Cargo.toml', '[workspace]\n');
  for (const name of [...NATIVE_NOTICES, 'NPM.txt', 'README.md', 'SAPLING-PARAMETERS.md']) write(join('licenses', name), `${name} notices\n`);
  const git = (...args) => execFileSync('git', ['-C', base, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q');
  git('add', 'bindings');
  git('commit', '-q', '-m', 'bindings');
  const revision = git('rev-parse', 'HEAD:bindings');
  write('dist/react-native/build.json', JSON.stringify({ nativeRevision: revision }));
  const header = readFileSync(join(root, 'packages/react-native/include/zakura_native.h'));
  // `symbols`: the symbol files build-mobile keeps beside the libraries, by path, as their
  // data and receipt entry.
  const output = (name, variant, files, symbols = {}) => {
    const artifacts = {};
    for (const [path, data] of Object.entries(files)) {
      write(join(name, path), data);
      artifacts[path] = createHash('sha256').update(data).digest('hex');
    }
    for (const [path, { data }] of Object.entries(symbols)) write(join(name, path), data);
    write(join(name, 'include/zakura_native.h'), header);
    const targets = [...new Set(Object.keys(files).map(path => path.split('/')[0]))];
    write(join(name, 'native-build.json'), JSON.stringify({ format: 'zakura-native-build/1', abiVersion: 1, revision,
      tree: revision, lockSha256: '0'.repeat(64), androidApi: 24, targets, artifacts,
      ...(Object.keys(symbols).length ? { symbols: Object.fromEntries(Object.entries(symbols).map(([path, { entry }]) => [path, entry])) } : {}),
      ...(variant ? { variant } : {}) }));
    return join(base, name);
  };
  const android = (name, variant, library = abi => `${variant} ${abi}`, symbols = {}) => output(name, variant,
    Object.fromEntries(['arm64-v8a', 'x86_64'].map(abi => [`android/jniLibs/${abi}/libzcashjs_bindings_native.so`, library(abi)])), symbols);
  const ios = (name, variant, archive = iosArchive(`${variant} archive`), symbols = {}) => output(name, variant, {
    'ios/ZakuraNative.xcframework/Info.plist': `${variant} plist`, 'ios/ZakuraNative.xcframework/ios-arm64/libzcashjs_bindings_native.a': archive }, symbols);
  const wallet = join(base, 'packages/react-native');
  const voting = join(base, 'packages/react-native-voting');
  const dir = name => join(base, 'packages', name);
  const receipt = pkg => JSON.parse(readFileSync(join(pkg, 'native-build.json'), 'utf8'));
  return { base, android, ios, wallet, voting, dir, receipt, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

// The files `npm pack` would put in the tarball.
const packed = pkg => JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'],
  { cwd: pkg, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))[0].files.map(({ path }) => path).sort();

test('voting outputs assemble @zcashlabs/zcash.js-native-voting from packages/react-native', () => {
  const { base, android, ios, wallet, voting, receipt, cleanup } = packagingFixture();
  try {
    buildReactNativePackage({ base, outputs: [android('android-wallet', 'wallet'), ios('ios-wallet', 'wallet')], require: ['android', 'ios'] });
    const walletFiles = readFileSync(join(wallet, 'android/src/main/jniLibs/x86_64/libzcashjs_bindings_native.so'), 'utf8');
    buildReactNativePackage({ base, outputs: [android('android-voting', 'voting'), ios('ios-voting', 'voting')],
      variant: 'voting', require: ['android', 'ios'] });
    assert.equal(receipt(voting).variant, 'voting');
    assert.deepEqual(receipt(voting).targets, ['android', 'ios']);
    assert.equal(checkReactNativePackage({ base, variant: 'voting' }).variant, 'voting');
    // The wallet package is untouched.
    assert.equal(receipt(wallet).variant, 'wallet');
    assert.equal(readFileSync(join(wallet, 'android/src/main/jniLibs/x86_64/libzcashjs_bindings_native.so'), 'utf8'), walletFiles);
    assert.equal(checkReactNativePackage({ base }).variant, 'wallet');
    // The voting libraries, at the paths the copied CMakeLists.txt, build.gradle and podspec load.
    assert.equal(readFileSync(join(voting, 'android/src/main/jniLibs/x86_64/libzcashjs_bindings_native.so'), 'utf8'), 'VOTING X86_64');
    assert.equal(readFileSync(join(voting, 'ios/ZakuraNative.xcframework/Info.plist'), 'utf8'), 'voting plist');
    assert.match(readFileSync(join(voting, 'android/CMakeLists.txt'), 'utf8'),
      /\$\{CMAKE_CURRENT_LIST_DIR\}\/src\/main\/jniLibs\/\$\{ANDROID_ABI\}\/libzcashjs_bindings_native\.so/);
    assert.match(readFileSync(join(voting, 'ZakuraNative.podspec'), 'utf8'), /vendored_frameworks = "ios\/ZakuraNative\.xcframework"/);
    assert.equal(readFileSync(join(voting, 'LICENSE'), 'utf8'), readFileSync(join(root, 'LICENSE'), 'utf8'));
    // npm packs the same files under the same paths as -native.
    const files = packed(voting);
    assert.deepEqual(files, packed(wallet));
    for (const path of ['package.json', 'index.js', 'install.js', 'app.plugin.js', 'native-build.json', 'licenses/NATIVE.txt',
      'src/NativeZakura.ts', 'ZakuraNative.podspec', 'android/src/main/jniLibs/arm64-v8a/libzcashjs_bindings_native.so']) {
      assert.ok(files.includes(path), path);
    }
  } finally {
    cleanup();
  }
});

test('the voting package is reassembled from scratch, and its guard refuses stale copies', () => {
  const { base, android, wallet, voting, cleanup } = packagingFixture();
  try {
    const outputs = [android('android-voting', 'voting')];
    buildReactNativePackage({ base, outputs, variant: 'voting' });
    writeFileSync(join(voting, 'stale.js'), 'left behind');
    buildReactNativePackage({ base, outputs, variant: 'voting' });
    assert.ok(!existsSync(join(voting, 'stale.js')));
    // A change to packages/react-native after assembly: the copy no longer matches.
    writeFileSync(join(wallet, 'index.js'), `${readFileSync(join(wallet, 'index.js'), 'utf8')}// changed\n`);
    assert.throws(() => checkReactNativePackage({ base, variant: 'voting', require: ['android'] }),
      /packages\/react-native-voting\/index\.js differs from packages\/react-native\/index\.js/);
    rmSync(join(voting, 'url.js'));
    assert.throws(() => checkReactNativePackage({ base, variant: 'voting', require: ['android'] }), /does not hold packages\/react-native's files/);
  } finally {
    cleanup();
  }
});

test('packaging refuses outputs of the other variant', () => {
  const { base, android, ios, cleanup } = packagingFixture();
  try {
    const voting = android('android-voting', 'voting');
    assert.throws(() => buildReactNativePackage({ base, outputs: [voting] }),
      /is a voting build, not wallet; package it as @zcashlabs\/zcash.js-native-voting with --variant voting/);
    // A receipt without a variant is a wallet build.
    assert.throws(() => buildReactNativePackage({ base, outputs: [ios('ios-old', undefined)], variant: 'voting' }),
      /is a wallet build, not voting; build it with `cargo xtask build-mobile --variant voting`/);
    assert.throws(() => buildReactNativePackage({ base, outputs: [voting, ios('ios-wallet', 'wallet')], variant: 'voting' }),
      /ios-wallet is a wallet build, not voting/);
    assert.throws(() => buildReactNativePackage({ base, outputs: [voting], variant: 'governance' }), /unknown variant governance/);
  } finally {
    cleanup();
  }
});

test('the packaging scripts report a failure as one line and exit 1', () => {
  const { base, cleanup } = packagingFixture();
  try {
    for (const [script, args, pattern] of [
      ['build-react-native-package.js', [join(base, 'missing')], /^React Native package not built: ENOENT: .*missing\/native-build\.json'$/],
      ['build-react-native-package.js', [], /^React Native package not built: usage: /],
      ['check-react-native-package.js', ['--variant', 'governance'], /^@zcashlabs\/zcash.js-native cannot be packed: unknown variant governance/],
    ]) {
      const { status, stderr } = spawnSync(process.execPath, [join(root, 'scripts', script), ...args], { cwd: base, encoding: 'utf8' });
      assert.equal(status, 1, script);
      assert.equal(stderr.trim().split('\n').length, 1, stderr);
      assert.match(stderr.trim(), pattern);
    }
  } finally {
    cleanup();
  }
});

test('each prepack guard takes only its own variant, unmixed', () => {
  const { base, android, ios, wallet, voting, receipt, cleanup } = packagingFixture();
  try {
    buildReactNativePackage({ base, outputs: [android('android-wallet', undefined), ios('ios-wallet', 'wallet')] });
    buildReactNativePackage({ base, outputs: [android('android-voting', 'voting'), ios('ios-voting', 'voting')], variant: 'voting' });
    const replace = (pkg, change) => {
      const changed = structuredClone(receipt(pkg));
      change(changed);
      writeFileSync(join(pkg, 'native-build.json'), JSON.stringify(changed));
    };
    // -native holds the wallet build only.
    const original = receipt(wallet);
    replace(wallet, changed => { changed.variant = 'voting'; });
    assert.throws(() => checkReactNativePackage({ base }),
      /packages\/react-native holds a voting build, but takes only the wallet build.*packed as packages\/react-native-voting/);
    writeFileSync(join(wallet, 'native-build.json'), JSON.stringify(original));
    replace(wallet, changed => { changed.builds[0].variant = 'voting'; });
    assert.throws(() => checkReactNativePackage({ base }), /holds a voting build/);
    // -native-voting holds the voting build only, from voting outputs only.
    replace(voting, changed => { changed.builds[1].variant = 'wallet'; });
    assert.throws(() => checkReactNativePackage({ base, variant: 'voting' }), /react-native-voting holds a wallet build/);
    replace(voting, changed => { changed.builds[1].variant = 'voting'; changed.variant = undefined; });
    assert.throws(() => checkReactNativePackage({ base, variant: 'voting' }), /react-native-voting holds a wallet build/);
    assert.throws(() => checkReactNativePackage({ base, variant: 'governance' }), /unknown variant governance/);
  } finally {
    cleanup();
  }
});

test('one run assembles the package for both platforms and one per platform, from one source', () => {
  const { base, android, ios, wallet, dir, receipt, cleanup } = packagingFixture();
  try {
    const written = buildReactNativePackage({ base, outputs: [android('android-wallet', 'wallet'), ios('ios-wallet', 'wallet')] });
    assert.deepEqual(written.map(({ name }) => name),
      ['@zcashlabs/zcash.js-native', '@zcashlabs/zcash.js-native-android', '@zcashlabs/zcash.js-native-ios']);
    const [androidOnly, iosOnly] = [dir('react-native-android'), dir('react-native-ios')];
    assert.deepEqual(receipt(androidOnly).targets, ['android']);
    assert.deepEqual(receipt(iosOnly).targets, ['ios']);
    assert.deepEqual(Object.keys(receipt(androidOnly).artifacts).sort(),
      Object.keys(receipt(wallet).artifacts).filter(name => name.startsWith('android/')).sort());
    assert.equal(receipt(androidOnly).builds.length, 1);
    // Each packs its own platform's libraries and packages/react-native's files, nothing more.
    const files = packed(androidOnly);
    assert.ok(files.includes('android/src/main/jniLibs/arm64-v8a/libzcashjs_bindings_native.so'));
    assert.ok(!files.some(path => path.startsWith('ios/ZakuraNative.xcframework')));
    assert.ok(packed(iosOnly).includes('ios/ZakuraNative.xcframework/ios-arm64/libzcashjs_bindings_native.a'));
    assert.ok(!packed(iosOnly).some(path => path.startsWith('android/src/main/jniLibs')));
    // Each leaves out the other platform's glue too (#292): -android has no podspec or
    // Objective-C++, -ios no Gradle, CMake or Java.
    const shared = packed(wallet).filter(path => !path.startsWith('android/src/main/jniLibs') && !path.startsWith('ios/ZakuraNative.xcframework'));
    assert.deepEqual(files.filter(path => !path.startsWith('android/src/main/jniLibs')),
      shared.filter(path => path !== 'ZakuraNative.podspec' && !path.startsWith('ios/')));
    assert.deepEqual(packed(iosOnly).filter(path => !path.startsWith('ios/ZakuraNative.xcframework')),
      shared.filter(path => !path.startsWith('android/')));
    assert.ok(shared.includes('ZakuraNative.podspec') && shared.includes('android/CMakeLists.txt') && shared.includes('cpp/ZakuraJsi.cpp'));
    for (const pkg of [androidOnly, iosOnly]) assert.ok(!existsSync(join(pkg, pkg === iosOnly ? 'android' : 'ios')), pkg);
    for (const platform of ['android', 'ios']) assert.equal(checkReactNativePackage({ base, platform }).platform, platform);
    // A platform package holds only its own platform.
    cpSync(join(wallet, 'ios'), join(androidOnly, 'ios'), { recursive: true });
    assert.throws(() => checkReactNativePackage({ base, platform: 'android' }), /react-native-android\/ios\/ZakuraNative.xcframework\/.* is not in native-build.json/);
    writeFileSync(join(androidOnly, 'native-build.json'), JSON.stringify({ ...receipt(wallet) }));
    assert.throws(() => checkReactNativePackage({ base, platform: 'android' }), /ships only android, not ios/);
    // An Android-only run writes -native (Android only, as before) and -native-android, and leaves -native-ios alone.
    const before = receipt(iosOnly);
    buildReactNativePackage({ base, outputs: [android('android-again', 'wallet')] });
    assert.deepEqual(receipt(wallet).targets, ['android']);
    assert.deepEqual(receipt(iosOnly), before);
    assert.throws(() => checkReactNativePackage({ base }), /packages\/react-native has no ios build/);
    assert.throws(() => checkReactNativePackage({ base, platform: 'governance' }), /unknown platform governance/);
  } finally {
    cleanup();
  }
});

test('libraries are packed stripped, with the stripped hashes and the outputs\' own receipts', () => {
  const { base, android, ios, wallet, voting, receipt, cleanup } = packagingFixture();
  try {
    const outputs = [android('android-voting', 'voting'), ios('ios-voting', 'voting')];
    buildReactNativePackage({ base, outputs, variant: 'voting' });
    const library = 'android/jniLibs/x86_64/libzcashjs_bindings_native.so', archive = 'ios/ZakuraNative.xcframework/ios-arm64/libzcashjs_bindings_native.a';
    const packedReceipt = receipt(voting);
    assert.equal(packedReceipt.artifacts[library], sha('VOTING X86_64'));
    assert.equal(packedReceipt.artifacts[archive], sha(iosArchive('VOTING ARCHIVE')));
    assert.equal(packedReceipt.artifacts['ios/ZakuraNative.xcframework/Info.plist'], sha('voting plist'));
    assert.deepEqual(packedReceipt.stripped, { android: 'fake-strip android', ios: 'llvm-strip --strip-debug' });
    // The outputs keep their unstripped libraries, and the receipts they were verified against.
    assert.equal(readFileSync(join(outputs[0], library), 'utf8'), 'voting x86_64');
    assert.equal(packedReceipt.builds[0].artifacts[library], sha('voting x86_64'));
    assert.equal(packedReceipt.builds[1].artifacts[archive], sha(iosArchive('voting archive')));
    // --no-strip: assembled for a local app, refused by the prepack guard.
    buildReactNativePackage({ base, outputs: [android('android-wallet', 'wallet')], strip: false });
    assert.equal(readFileSync(join(wallet, 'android/src/main/jniLibs/x86_64/libzcashjs_bindings_native.so'), 'utf8'), 'wallet x86_64');
    assert.equal(receipt(wallet).stripped, undefined);
    assert.throws(() => checkReactNativePackage({ base, require: ['android'] }), /holds unstripped android libraries/);
    assert.doesNotThrow(() => checkReactNativePackage({ base, require: ['android'], unstripped: true }));
  } finally {
    cleanup();
  }
});

test('iOS archives that export more than the C ABI are refused (#282)', () => {
  const { base, ios, cleanup } = packagingFixture();
  try {
    const sqlite = ['_zb_abi_version', '_sqlite3_open_v2', '_sqlite3_close', '_rustsecp256k1_v0_14_context_create'];
    // The staticlib as cargo builds it exports the bundled SQLite: an app's own SQLite would clash with it.
    assert.throws(() => buildReactNativePackage({ base, outputs: [ios('ios-leaky', 'wallet', iosArchive('leaky', sqlite))] }),
      /libzcashjs_bindings_native\.a exports 3 symbols outside the C ABI \(_zb_\*\), such as _rustsecp256k1_v0_14_context_create, _sqlite3_close, _sqlite3_open_v2/);
    // Prelinked by build-mobile, the same symbols are local.
    assert.doesNotThrow(() => buildReactNativePackage({ base, outputs: [ios('ios-hidden', 'wallet', iosArchive('hidden', SYMBOLS, sqlite.slice(1)))] }));
    assert.throws(() => buildReactNativePackage({ base, outputs: [ios('ios-empty', 'wallet', iosArchive('empty', ['_zb_call']))] }),
      /does not export the C ABI \(_zb_abi_version\)/);
    assert.throws(() => buildReactNativePackage({ base, outputs: [ios('ios-text', 'wallet', 'not an archive')] }),
      /libzcashjs_bindings_native\.a is not a static archive of 64-bit Mach-O objects/);
  } finally {
    cleanup();
  }
});

test('Mach-O archive exports are what nm -g --defined-only lists', () => {
  const work = mkdtempSync(join(tmpdir(), 'zcash-macho-'));
  try {
    const path = join(work, 'lib.a');
    writeFileSync(path, iosArchive('text', ['_zb_call', '_zb_abi_version']));
    assert.deepEqual(machoArchiveExports(path), ['_zb_abi_version', '_zb_call']);
    writeFileSync(path, iosArchive('text', [], ['_sqlite3_open']));
    assert.deepEqual(machoArchiveExports(path), []);
    // A universal archive: every architecture's symbols.
    const slices = [iosArchive('arm64', ['_zb_abi_version']), iosArchive('x86_64', ['_zb_abi_version', '_sqlite3_open'])];
    const header = Buffer.alloc(8 + slices.length * 20);
    header.writeUInt32BE(0xcafebabe, 0);
    header.writeUInt32BE(slices.length, 4);
    let offset = 4096;
    slices.forEach((slice, index) => {
      header.writeUInt32BE(offset, 8 + index * 20 + 8);
      header.writeUInt32BE(slice.length, 8 + index * 20 + 12);
      offset += 4096;
    });
    const fat = Buffer.alloc(offset);
    header.copy(fat);
    slices.forEach((slice, index) => slice.copy(fat, 4096 * (index + 1)));
    writeFileSync(path, fat);
    assert.deepEqual(machoArchiveExports(path), ['_sqlite3_open', '_zb_abi_version']);
    writeFileSync(path, 'text');
    assert.equal(machoArchiveExports(path), undefined);
    writeFileSync(path, '!<arch>\n');
    assert.equal(machoArchiveExports(path), undefined);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('iOS archives with LLVM bitcode are refused (#290)', () => {
  const { base, ios, cleanup } = packagingFixture();
  try {
    // What rustc leaves in every object when Cargo skips LTO: an __LLVM,__bitcode section.
    const bitcode = iosArchive('bitcode', SYMBOLS, [], [['__TEXT', '__text'], ['__LLVM', '__bitcode']]);
    assert.throws(() => buildReactNativePackage({ base, outputs: [ios('ios-bitcode', 'wallet', bitcode)] }),
      /libzcashjs_bindings_native\.a holds LLVM bitcode \(__LLVM\/__bitcode\) in 1 objects, such as native\.o; .* with LTO/);
    assert.doesNotThrow(() => buildReactNativePackage({ base, outputs: [ios('ios-machine-code', 'wallet')] }));
  } finally {
    cleanup();
  }
});

test('Mach-O archive bitcode is an __LLVM segment, a __bitcode section or a bitcode member', () => {
  const work = mkdtempSync(join(tmpdir(), 'zcash-bitcode-'));
  try {
    const path = join(work, 'lib.a');
    const check = archive => {
      writeFileSync(path, archive);
      return machoArchiveBitcode(path);
    };
    assert.deepEqual(check(iosArchive('text')), []);
    assert.deepEqual(check(iosArchive('text', SYMBOLS, [], [['__TEXT', '__text'], ['__LLVM', '__bitcode']])), ['native.o']);
    assert.deepEqual(check(iosArchive('text', SYMBOLS, [], [['__LLVM', '__cmdline']])), ['native.o']);
    assert.deepEqual(check(iosArchive('text', SYMBOLS, [], [['__DATA', '__bitcode']])), ['native.o']);
    // A bare bitcode member (what -C linker-plugin-lto writes), under a BSD long name.
    const long = 'compiler_builtins.cgu.0.rcgu.o';
    const member = Buffer.concat([Buffer.from(long.padEnd(32, '\0')), Buffer.from([0x42, 0x43, 0xc0, 0xde, 1, 2, 3, 4])]);
    assert.deepEqual(check(Buffer.concat([iosArchive('text'), archiveMember(`#1/32`, member)])), [long]);
    assert.equal(check('text'), undefined);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('the symbol files stay in the outputs, recorded in the receipts (#291)', () => {
  const { base, android, ios, wallet, dir, receipt, cleanup } = packagingFixture();
  try {
    const symbol = (data, extra = {}) => ({ data, entry: { sha256: sha(data), ...extra } });
    const androidSymbols = Object.fromEntries(['arm64-v8a', 'x86_64'].map(abi =>
      [`symbols/android/${abi}/libzcashjs_bindings_native.so`, symbol(`unstripped ${abi}`, { buildId: `${abi}-id` })]));
    const iosSymbols = { 'symbols/ios/aarch64-apple-ios/libzcashjs_bindings_native.a': symbol('unstripped archive') };
    buildReactNativePackage({ base, outputs: [android('android-wallet', 'wallet', undefined, androidSymbols),
      ios('ios-wallet', 'wallet', undefined, iosSymbols)] });
    const entries = symbols => Object.fromEntries(Object.entries(symbols).map(([path, { entry }]) => [path, entry]));
    assert.deepEqual(receipt(wallet).symbols, { ...entries(androidSymbols), ...entries(iosSymbols) });
    assert.deepEqual(receipt(dir('react-native-android')).symbols, entries(androidSymbols));
    assert.deepEqual(receipt(dir('react-native-ios')).symbols, entries(iosSymbols));
    // Never in a package.
    for (const pkg of [wallet, dir('react-native-android'), dir('react-native-ios')]) {
      assert.ok(!packed(pkg).some(path => path.includes('symbols') || path.includes('unstripped')), pkg);
    }
    // A symbol file that is missing or differs from the receipt is refused.
    const changed = android('android-changed', 'wallet', undefined, androidSymbols);
    writeFileSync(join(changed, 'symbols/android/x86_64/libzcashjs_bindings_native.so'), 'another build');
    assert.throws(() => buildReactNativePackage({ base, outputs: [changed] }), /symbol file checksum: symbols\/android\/x86_64\//);
    const missing = android('android-missing', 'wallet', undefined, androidSymbols);
    rmSync(join(missing, 'symbols'), { recursive: true });
    assert.throws(() => buildReactNativePackage({ base, outputs: [missing] }), /missing symbol file symbols\/android\/arm64-v8a\//);
  } finally {
    cleanup();
  }
});

test('Android libraries need a GNU build-id, the one of their symbol files (#291)', { skip: !hasTools('cc') }, () => {
  const { base, android, receipt, wallet, cleanup } = packagingFixture();
  try {
    const work = join(base, 'elf');
    mkdirSync(work);
    writeFileSync(join(work, 'a.c'), 'int zakura_answer(void) { return 42; }\n');
    const library = (name, ...flags) => {
      execFileSync('cc', ['-shared', '-fPIC', ...flags, '-o', join(work, name), join(work, 'a.c')]);
      return readFileSync(join(work, name));
    };
    const [withId, other, without] = [library('id.so', '-Wl,--build-id=sha1'), library('other.so', '-Wl,--build-id=sha1', '-DOTHER=1', '-O1'),
      library('none.so', '-Wl,--build-id=none')];
    const id = elfBuildId(join(work, 'id.so'));
    assert.match(id, /^[0-9a-f]{40}$/);
    assert.equal(id, execFileSync('readelf', ['-n', join(work, 'id.so')], { encoding: 'utf8' }).match(/Build ID: ([0-9a-f]+)/)[1]);
    assert.equal(elfBuildId(join(work, 'none.so')), null);
    assert.equal(elfBuildId(join(work, 'a.c')), undefined);
    const symbols = buildId => Object.fromEntries(['arm64-v8a', 'x86_64'].map(abi =>
      [`symbols/android/${abi}/libzcashjs_bindings_native.so`, { data: withId, entry: { sha256: sha(withId), buildId } }]));
    const pack = (name, data, buildId = id) => buildReactNativePackage({ base, strip: false,
      outputs: [android(name, 'wallet', () => data, symbols(buildId))] });
    pack('android-id', withId);
    assert.equal(receipt(wallet).symbols['symbols/android/x86_64/libzcashjs_bindings_native.so'].buildId, id);
    assert.throws(() => pack('android-none', without), /arm64-v8a\/libzcashjs_bindings_native\.so has no GNU build-id/);
    assert.throws(() => pack('android-other', other), /is not the library of the symbol file its receipt names/);
    assert.throws(() => pack('android-wrong', withId, 'f'.repeat(40)), /is not the library of the symbol file its receipt names/);
  } finally {
    cleanup();
  }
});

test('the strip commands come from LLVM_STRIP, PATH, the NDK or rustup, never Xcode', () => {
  const ndk = mkdtempSync(join(tmpdir(), 'zcash-ndk-'));
  try {
    assert.deepEqual(stripCommands({ env: { LLVM_STRIP: '/opt/llvm/bin/llvm-strip' }, os: 'linux' }),
      { android: ['/opt/llvm/bin/llvm-strip', '--strip-unneeded'], ios: ['/opt/llvm/bin/llvm-strip', '--strip-debug'] });
    // Never Xcode's strip: it breaks Rust static archives (duplicate symbols at link).
    assert.deepEqual(stripCommands({ env: { LLVM_STRIP: '/opt/llvm-strip' }, os: 'darwin' }).ios, ['/opt/llvm-strip', '--strip-debug']);
    const tool = join(ndk, 'toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip');
    mkdirSync(dirname(tool), { recursive: true });
    writeFileSync(tool, '');
    const found = stripCommands({ env: { PATH: '', ANDROID_NDK_HOME: ndk }, os: 'linux' });
    // llvm-strip on this machine's PATH comes first.
    assert.ok(found.android[0] === tool || found.android[0].endsWith('llvm-strip'), found.android[0]);
    assert.throws(() => systemStrip({})('android', '/x.so'), /no strip tool for the android libraries: set LLVM_STRIP or ANDROID_NDK_HOME/);
    assert.throws(() => systemStrip({})('ios', '/x.a'), /no strip tool for the ios libraries: set LLVM_STRIP/);
  } finally {
    rmSync(ndk, { recursive: true, force: true });
  }
});

test('an Android library with its symbol table or debug sections is unstripped', { skip: !hasTools('cc', 'strip') }, () => {
  const work = mkdtempSync(join(tmpdir(), 'zcash-elf-'));
  try {
    writeFileSync(join(work, 'a.c'), 'int zakura_answer(void) { return 42; }\n');
    execFileSync('cc', ['-g', '-shared', '-fPIC', '-o', join(work, 'liba.so'), join(work, 'a.c')]);
    assert.equal(elfUnstripped(join(work, 'liba.so')), true);
    execFileSync('strip', ['--strip-unneeded', join(work, 'liba.so')]);
    assert.equal(elfUnstripped(join(work, 'liba.so')), false);
    assert.equal(elfUnstripped(join(work, 'a.c')), undefined);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('each native package carries only the notices of its native library (#292)', () => {
  const { base, android, ios, wallet, dir, cleanup } = packagingFixture();
  try {
    buildReactNativePackage({ base, outputs: [android('android-wallet', 'wallet'), ios('ios-wallet', 'wallet')] });
    for (const pkg of [wallet, dir('react-native-android'), dir('react-native-ios')]) {
      const notices = packed(pkg).filter(path => path.startsWith('licenses/'));
      assert.deepEqual(notices, [...NATIVE_NOTICES, 'README.md'].map(name => `licenses/${name}`).sort(), pkg);
      assert.equal(readFileSync(join(pkg, 'licenses/README.md'), 'utf8'), NATIVE_NOTICES_README);
      assert.equal(readFileSync(join(pkg, 'licenses/NATIVE.txt'), 'utf8'), 'NATIVE.txt notices\n');
    }
    // The README says what applies, and nothing about proving parameters.
    assert.doesNotMatch(NATIVE_NOTICES_README, /Sapling|proving/i);
    for (const name of NATIVE_NOTICES) assert.match(NATIVE_NOTICES_README, new RegExp(name.replace('.', '\\.')));
    // The guard refuses notices that are missing, extra or stale.
    writeFileSync(join(wallet, 'licenses/NPM.txt'), 'NPM.txt notices\n');
    assert.throws(() => checkReactNativePackage({ base }), /packages\/react-native\/licenses must hold exactly CODECS\.txt/);
    rmSync(join(wallet, 'licenses/NPM.txt'));
    writeFileSync(join(base, 'licenses/NATIVE.txt'), 'newer notices\n');
    assert.throws(() => checkReactNativePackage({ base }), /licenses\/NATIVE\.txt differs from the repository's licenses\/NATIVE\.txt/);
    writeFileSync(join(base, 'licenses/NATIVE.txt'), 'NATIVE.txt notices\n');
    writeFileSync(join(wallet, 'licenses/README.md'), 'notices\n');
    assert.throws(() => checkReactNativePackage({ base }), /packages\/react-native\/licenses\/README\.md/);
  } finally {
    cleanup();
  }
});

test('the prepack guard runs the check in the repository and skips outside it (#292)', () => {
  const work = mkdtempSync(join(tmpdir(), 'zcash-prepack-'));
  try {
    const prepack = (cwd, path) => spawnSync(manifest(path).scripts.prepack, { cwd, shell: true, encoding: 'utf8' });
    // In the repository: the check, with the package's flags (no libraries are built here).
    let run = prepack(join(root, 'packages/react-native-voting-ios'), 'packages/react-native-voting-ios');
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /^@zcashlabs\/zcash\.js-native-voting-ios cannot be packed: packages\/react-native-voting-ios has no native-build\.json/m);
    // A git-URL or copied install, without the repository's scripts/: not checked, not broken.
    mkdirSync(join(work, 'a/b'), { recursive: true });
    run = prepack(join(work, 'a/b'), 'packages/react-native');
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /^Not checked: no \.\.\/\.\.\/scripts\/check-react-native-package\.js outside the zcash\.js repository$/m);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('the native packages declare the Node their build tooling needs and a podspec source CocoaPods can fetch (#292)', () => {
  for (const { dir, name } of NATIVE_PACKAGES) {
    // React Native 0.79's own minimum: app.plugin.js and react-native.config.js run in the app's tooling.
    assert.deepEqual(manifest(dir).engines, { node: '>=18' }, dir);
    assert.equal(manifest(dir).peerDependencies['react-native'], '>=0.79.0', dir);
    assert.equal(manifest(dir).name, name);
  }
  // Not a Git tag that may not exist: the npm tarball of the package the podspec is in.
  assert.match(readFileSync(join(root, 'packages/react-native/ZakuraNative.podspec'), 'utf8'),
    /s\.source\s*=\s*\{ :http => "https:\/\/registry\.npmjs\.org\/#\{package\["name"\]\}\/-\/#\{package\["name"\]\.split\("\/"\)\.last\}-#\{package\["version"\]\}\.tgz",\s*:flatten => true \}/);
});

test('the iOS packages carry a privacy manifest for the required-reason APIs the library calls (#289)', () => {
  // What `plutil -convert json` makes of the committed manifest.
  assert.deepEqual(checkPrivacyManifest(join(root, 'packages/react-native')), {
    NSPrivacyTracking: false, NSPrivacyTrackingDomains: [], NSPrivacyCollectedDataTypes: [],
    NSPrivacyAccessedAPITypes: [
      { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryFileTimestamp', NSPrivacyAccessedAPITypeReasons: ['C617.1'] },
      { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryDiskSpace', NSPrivacyAccessedAPITypeReasons: ['E174.1'] },
    ],
  });
  const { base, android, ios, wallet, voting, dir, cleanup } = packagingFixture();
  try {
    buildReactNativePackage({ base, outputs: [android('android-wallet', 'wallet'), ios('ios-wallet', 'wallet')] });
    buildReactNativePackage({ base, outputs: [ios('ios-voting', 'voting')], variant: 'voting' });
    // Every iOS-capable package packs it.
    for (const pkg of [wallet, dir('react-native-ios'), voting, dir('react-native-voting-ios')]) {
      assert.ok(packed(pkg).includes('ios/PrivacyInfo.xcprivacy'), pkg);
    }
    const manifest = join(wallet, 'ios/PrivacyInfo.xcprivacy'), original = readFileSync(manifest, 'utf8');
    const refused = (change, pattern) => {
      writeFileSync(manifest, change(original));
      assert.throws(() => checkReactNativePackage({ base }), pattern);
      writeFileSync(manifest, original);
    };
    refused(text => text.replace('<false/>', '<true/>'), /NSPrivacyTracking must be false/);
    refused(text => text.replace('E174.1', 'C617.1'), /C617\.1 is not a reason for NSPrivacyAccessedAPICategoryDiskSpace/);
    refused(text => text.replace('NSPrivacyAccessedAPICategoryDiskSpace', 'NSPrivacyAccessedAPICategoryUserDefaults'),
      /E174\.1 is not a reason for NSPrivacyAccessedAPICategoryUserDefaults/);
    refused(text => text.replace(/\t\t<dict>\n(?:(?!<\/dict>)[\s\S])*DiskSpace[\s\S]*?<\/dict>\n/, ''),
      /does not declare NSPrivacyAccessedAPICategoryDiskSpace/);
    refused(text => text.replace('<array/>\n\t<key>NSPrivacyCollectedDataTypes</key>', '<array/>\n\t<key>NSPrivacyCollectedDataTypes</key>\n\t<array><dict/></array>\n\t<key>Other</key>'),
      /NSPrivacyCollectedDataTypes must be empty/);
    refused(text => text.replace('</dict>\n</plist>', '</plist>'), /is not a valid property list/);
    rmSync(manifest);
    assert.throws(() => checkReactNativePackage({ base }), /packages\/react-native has no ios\/PrivacyInfo\.xcprivacy/);
    writeFileSync(manifest, original);
    const podspec = join(wallet, 'ZakuraNative.podspec'), spec = readFileSync(podspec, 'utf8');
    writeFileSync(podspec, spec.replace(/^\s*s\.resource_bundles.*\n/m, ''));
    assert.throws(() => checkReactNativePackage({ base }), /podspec does not ship ios\/PrivacyInfo\.xcprivacy as the ZakuraNativePrivacy resource bundle/);
    writeFileSync(podspec, spec);
    assert.doesNotThrow(() => checkReactNativePackage({ base }));
  } finally {
    cleanup();
  }
});

test('property lists are parsed strictly', () => {
  const plist = body => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${body}</plist>\n`;
  assert.deepEqual(parsePlist(plist('<dict><key>a &amp; b</key><array><string>x</string><integer>-2</integer><true/><string/></array><key>c</key><dict/></dict>')),
    { 'a & b': ['x', -2, true, ''], c: {} });
  for (const [body, pattern] of [['<dict><key>a</key></dict>', /unsupported property list element <\/dict>/],
    ['<dict><string>a</string></dict>', /expected <key>/], ['<dict><key>a</key><true/><key>a</key><false/></dict>', /duplicate key a/],
    ['<date>2024-01-01T00:00:00Z</date>', /unsupported property list element <date>/], ['<true/><true/>', /one value in <plist>/],
    ['<array><string>a</array>', /unterminated <string>/]]) {
    assert.throws(() => parsePlist(plist(body)), pattern, body);
  }
  assert.throws(() => parsePlist('{"NSPrivacyTracking": false}'), /not an XML property list/);
});

test('CI points the example at packed tarballs, as an app installs them (#292)', async () => {
  const { exampleFromPacks, tarball } = await import('../../scripts/example-from-packs.js');
  const work = mkdtempSync(join(tmpdir(), 'zcash-example-packs-'));
  try {
    const example = join(work, 'example'), packs = join(work, 'packs');
    mkdirSync(example);
    mkdirSync(packs);
    writeFileSync(join(example, 'package.json'), readFileSync(join(root, 'examples/react-native/package.json')));
    const version = manifest('.').version;
    assert.equal(tarball('@zcashlabs/zcash.js-native', '1.0.0-rc.2'), 'zcashlabs-zcash.js-native-1.0.0-rc.2.tgz');
    assert.throws(() => exampleFromPacks({ packs, example }), /no .*zcashlabs-zcash\.js-.*\.tgz: run npm pack/);
    for (const name of ['@zcashlabs/zcash.js', '@zcashlabs/zcash.js-native']) writeFileSync(join(packs, tarball(name, version)), '');
    const dependencies = exampleFromPacks({ packs, example, expo: '58' });
    assert.equal(dependencies['@zcashlabs/zcash.js'], `file:${join(packs, tarball('@zcashlabs/zcash.js', version))}`);
    assert.equal(dependencies['@zcashlabs/zcash.js-native'], `file:${join(packs, tarball('@zcashlabs/zcash.js-native', version))}`);
    assert.equal(dependencies.expo, '~58.0.0');
    assert.deepEqual(JSON.parse(readFileSync(join(example, 'package.json'), 'utf8')).dependencies, dependencies);
    assert.throws(() => exampleFromPacks({ packs, example, expo: 'latest' }), /--expo takes an Expo SDK major version/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

function hasTools(...tools) {
  return tools.every(tool => spawnSync('which', [tool]).status === 0) && process.platform === 'linux';
}

// The modules a package entry imports, transitively, by relative path, with every bare
// specifier and asset (`new URL('./x', import.meta.url)`) it names.
function importGraph(entry) {
  const seen = new Set(), bare = new Set(), assets = new Set();
  const visit = path => {
    if (seen.has(path)) return;
    seen.add(path);
    const code = readFileSync(path, 'utf8');
    for (const [, spec] of code.matchAll(/(?:^\s*(?:import|export)\s[^;'"]*?\bfrom\s*|^\s*import\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/gm)) {
      if (spec.startsWith('.')) visit(resolve(dirname(path), spec)); else bare.add(spec);
    }
    for (const [, spec] of code.matchAll(/new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url/g)) assets.add(resolve(dirname(path), spec));
  };
  visit(entry);
  return { modules: [...seen], bare: [...bare], assets: [...assets] };
}

test('React Native resolves the voting package to modules that never import the engine or its wasm (#391)', async () => {
  const pkg = join(root, 'packages/voting'), voting = manifest('packages/voting');
  // What Metro resolves: the `react-native` field and condition of each export.
  const entries = [voting['react-native'], voting.exports['.']['react-native'], voting.exports['./engine']['react-native']];
  assert.deepEqual(entries, ['index.js', './index.js', './engine/react-native.js']);
  for (const entry of entries) {
    const { modules, bare, assets } = importGraph(join(pkg, entry));
    assert.deepEqual(bare, [], `${entry} imports ${bare.join()}`);
    assert.deepEqual(assets, [], entry);
    assert.ok(!modules.some(path => /engine\/(node|browser|packaged|wasi|thread)/.test(path)), `${entry}: ${modules.join()}`);
  }
  // The `react-native` condition comes first, before `browser` and `default` (Metro takes the first match).
  assert.equal(Object.keys(voting.exports['./engine'])[1], 'react-native');
  const { createEngine } = await import('../../packages/voting/engine/react-native.js');
  await assert.rejects(createEngine({}), { code: 'RUNTIME_UNAVAILABLE', message: /On React Native, voting runs on @zcashlabs\/zcash.js-native-voting/ });
  // Node and browsers do reach it, through the one literal import.
  for (const entry of ['engine/node.js', 'engine/browser.js']) {
    assert.ok(importGraph(join(pkg, entry)).bare.includes('@zcashlabs/zcash.js-voting-engine'), entry);
  }
});

test('the voting engine is its own package, a dependency of the voting package (#391)', () => {
  const { base, cleanup } = packagingFixture();
  try {
    // The voting package packs its JavaScript only: no engine.wasm, no third-party notices.
    const voting = packed(join(root, 'packages/voting'));
    assert.ok(!voting.some(path => path.endsWith('.wasm') || path.startsWith('licenses/') || path === 'engine/build.json'), voting.join());
    assert.ok(voting.includes('engine/node.js') && voting.includes('engine/packaged.js'));
    assert.equal(manifest('packages/voting').scripts, undefined, 'nothing to build at prepack');
    assert.equal(manifest('packages/voting').exports['./engine.wasm'], undefined);
    // A WASI voting build of the fixture's bindings/, assembled into the engine package.
    const revision = execFileSync('git', ['-C', base, 'rev-parse', 'HEAD:bindings'], { encoding: 'utf8' }).trim();
    const output = join(base, 'voting-wasi'), bytes = Buffer.from('\0asm synthetic engine');
    mkdirSync(join(output, 'wasi'), { recursive: true });
    writeFileSync(join(output, 'wasi/engine.wasm'), bytes);
    const receipt = { format: 'zakura-native-build/1', abiVersion: 1, revision, variant: 'voting', artifacts: { 'wasi/engine.wasm': sha(bytes) } };
    writeFileSync(join(output, 'native-build.json'), JSON.stringify(receipt));
    // A given output's dependency graph is checked against the license inventory too.
    const checked = [];
    buildVotingPackage({ base, output, notices: (native, built, options) => checked.push([native.revision, built.variant, options.voting]) });
    assert.deepEqual(checked, [[revision, 'voting', true]]);
    const pkg = join(base, 'packages/voting-engine');
    assert.ok(readFileSync(join(pkg, 'engine.wasm')).equals(bytes));
    assert.deepEqual(JSON.parse(readFileSync(join(pkg, 'build.json'), 'utf8')),
      { nativeRevision: revision, variant: 'voting', engine: { file: 'engine.wasm', bytes: bytes.length, sha256: sha(bytes) } });
    assert.deepEqual(packed(pkg).filter(path => !path.startsWith('licenses/')),
      ['LICENSE', 'README.md', 'build.json', 'engine.wasm', 'index.d.ts', 'index.js', 'package.json']);
    assert.ok(packed(pkg).includes('licenses/NATIVE.txt'));
    assert.equal(checkVotingEnginePackage({ base }).sha256, sha(bytes));
    // A failed license check stops the assembly.
    assert.throws(() => buildVotingPackage({ base, output, notices: () => { throw new Error('missing dependency notices: x@1'); } }),
      /missing dependency notices/);
    // The check refuses a changed engine, stale notices or another revision's build.
    writeFileSync(join(pkg, 'engine.wasm'), 'other');
    assert.throws(() => checkVotingEnginePackage({ base }), /engine\.wasm length/);
    writeFileSync(join(pkg, 'engine.wasm'), bytes);
    writeFileSync(join(base, 'licenses/NATIVE.txt'), 'newer notices\n');
    assert.throws(() => checkVotingEnginePackage({ base }), /licenses\/NATIVE\.txt differs/);
    writeFileSync(join(base, 'licenses/NATIVE.txt'), 'NATIVE.txt notices\n');
    const build = JSON.parse(readFileSync(join(pkg, 'build.json'), 'utf8'));
    writeFileSync(join(pkg, 'build.json'), JSON.stringify({ ...build, nativeRevision: '0'.repeat(40) }));
    assert.throws(() => checkVotingEnginePackage({ base }), /an engine of another bindings\/ revision/);
    writeFileSync(join(output, 'native-build.json'), JSON.stringify({ ...receipt, variant: 'wallet' }));
    assert.throws(() => buildVotingPackage({ base, output, notices: () => {} }), /variant/);
  } finally {
    cleanup();
  }
});

test('the voting engine prepack only checks, and skips outside the repository (#391)', () => {
  const work = mkdtempSync(join(tmpdir(), 'zcash-prepack-'));
  try {
    const { prepack } = manifest('packages/voting-engine').scripts;
    assert.match(prepack, /build-voting-package\.js'.*\[s,'--check'\]/);
    const run = cwd => spawnSync(prepack, { cwd, shell: true, encoding: 'utf8' });
    // In the repository: the check. It never builds: without an assembled engine it stops.
    if (!existsSync(join(root, 'packages/voting-engine/engine.wasm'))) {
      const result = run(join(root, 'packages/voting-engine'));
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /^@zcashlabs\/zcash\.js-voting-engine cannot be packed: packages\/voting-engine has no engine\.wasm/m);
    }
    mkdirSync(join(work, 'a/b'), { recursive: true });
    const outside = run(join(work, 'a/b'));
    assert.equal(outside.status, 0, outside.stderr);
    assert.match(outside.stderr, /^Not checked: no \.\.\/\.\.\/scripts\/build-voting-package\.js outside the zcash\.js repository$/m);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('the voting packages declare the SDK\'s Node (#391)', () => {
  for (const path of ['packages/voting', 'packages/voting-engine']) assert.deepEqual(manifest(path).engines, manifest('.').engines, path);
});

test('each native package\'s README, CMake, Gradle and podspec name that package (#391)', () => {
  const { base, android, ios, wallet, dir, cleanup } = packagingFixture();
  try {
    buildReactNativePackage({ base, outputs: [android('android-voting', 'voting'), ios('ios-voting', 'voting')], variant: 'voting' });
    const readme = pkg => readFileSync(join(pkg, 'README.md'), 'utf8');
    for (const [name, build, platforms, core] of [
      ['react-native-voting', 'the voting build', 'Android and iOS', 'an iOS XCFramework and Android libraries'],
      ['react-native-voting-android', 'the voting build', 'Android only', '(Android libraries'],
      ['react-native-voting-ios', 'the voting build', 'iOS only', '(an iOS XCFramework)']]) {
      const text = readme(dir(name)), packageName = `@zcashlabs/zcash.js-native${name.slice('react-native'.length)}`;
      assert.match(text, new RegExp(`^This is \`${packageName}\`, ${build}.* for ${platforms}\\.$`, 'm'), name);
      assert.ok(text.includes(core), name);
      assert.ok(text.includes(`"plugins": ["${packageName}"]`) && text.includes(`from '${packageName}';`), name);
      assert.ok(!text.includes('"plugins": ["@zcashlabs/zcash.js-native"]'), name);
    }
    assert.equal(readme(wallet), readFileSync(join(root, 'packages/react-native/README.md'), 'utf8'));
    assert.equal(nativeReadme(readme(wallet), nativePackage('wallet')), readme(wallet));
    // A stale or hand-edited copy is refused; so is a source README the copies cannot be made from.
    writeFileSync(join(dir('react-native-voting-ios'), 'README.md'), readme(wallet));
    assert.throws(() => checkReactNativePackage({ base, variant: 'voting', platform: 'ios' }), /react-native-voting-ios\/README\.md differs/);
    writeFileSync(join(wallet, 'README.md'), readme(wallet).replace('"plugins": ["@zcashlabs/zcash.js-native"]', '"plugins": []'));
    assert.throws(() => checkReactNativePackage({ base, variant: 'voting' }), /README\.md must hold `"plugins": \["@zcashlabs\/zcash\.js-native"\]` once/);
  } finally {
    cleanup();
  }
  // The glue every package ships unchanged names the package from its package.json.
  const glue = path => readFileSync(join(root, 'packages/react-native', path), 'utf8');
  for (const path of ['ZakuraNative.podspec', 'android/build.gradle', 'android/CMakeLists.txt']) {
    assert.doesNotMatch(glue(path), /@zcashlabs\/zcash\.js-native/, path);
  }
  assert.match(glue('ZakuraNative.podspec'), /family = package\["name"\]\.sub\(\/-\(android\|ios\)\\z\/, ""\)/);
  assert.match(glue('android/build.gradle'), /def family = packageName\.replaceFirst/);
  assert.match(glue('android/CMakeLists.txt'), /file\(READ "\$\{ZAKURA_ROOT\}\/package\.json"/);
});

test('--out writes the packages outside the checkout and leaves packages/ unchanged (#391)', () => {
  const { base, android, ios, wallet, voting, cleanup } = packagingFixture();
  try {
    const out = join(base, 'out');
    const tracked = () => execFileSync('git', ['-C', base, 'status', '--porcelain', '--untracked-files=all', 'packages'], { encoding: 'utf8' });
    const before = tracked();
    const written = buildReactNativePackage({ base, out, variant: 'voting',
      outputs: [android('android-voting', 'voting'), ios('ios-voting', 'voting')] });
    assert.deepEqual(written.map(({ path }) => path),
      ['react-native-voting', 'react-native-voting-android', 'react-native-voting-ios'].map(name => join(out, name)));
    assert.equal(tracked(), before, 'nothing written under packages/');
    assert.ok(!existsSync(join(voting, 'native-build.json')) && !existsSync(join(base, 'build')));
    for (const { path, platform } of written) {
      assert.equal(checkReactNativePackage({ base, variant: 'voting', platform, package: path }).platform, platform);
    }
    assert.deepEqual(packed(join(out, 'react-native-voting')).filter(path => !path.includes('jniLibs') && !path.includes('xcframework')),
      packed(wallet).filter(path => !['native-build.json'].includes(path) && !path.startsWith('licenses/')).concat(
        ['native-build.json', ...[...NATIVE_NOTICES, 'README.md'].map(name => `licenses/${name}`)]).sort());
    // The wallet package itself, copied with its committed files.
    const [walletOut] = buildReactNativePackage({ base, out, outputs: [android('android-wallet', 'wallet')] });
    assert.equal(walletOut.path, join(out, 'react-native'));
    assert.ok(!existsSync(join(wallet, 'native-build.json')));
    assert.ok(readFileSync(join(walletOut.path, 'index.js')).equals(readFileSync(join(wallet, 'index.js'))));
    // Checked against the checkout: a changed copy or another package.json is refused.
    writeFileSync(join(walletOut.path, 'index.js'), 'changed');
    assert.throws(() => checkReactNativePackage({ base, package: walletOut.path, require: ['android'] }), /index\.js differs from packages\/react-native\/index\.js/);
    writeFileSync(join(out, 'react-native-voting/package.json'), '{}');
    assert.throws(() => checkReactNativePackage({ base, variant: 'voting', package: join(out, 'react-native-voting') }),
      /react-native-voting\/package\.json differs from packages\/react-native-voting\/package\.json/);
    // The CLI takes --out too, and its prepack guard checks the package npm packs, wherever it is.
    const { status, stderr } = spawnSync(process.execPath, [join(root, 'scripts/build-react-native-package.js'), '--out'], { encoding: 'utf8' });
    assert.equal(status, 1);
    assert.match(stderr, /--out/);
  } finally {
    cleanup();
  }
});
