import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkCompanionPackages, verifyMobileBuild } from '../../scripts/build-native-wallet.js';
import { buildReactNativePackage } from '../../scripts/build-react-native-package.js';
import { checkReactNativePackage } from '../../scripts/check-react-native-package.js';

const root = resolve(import.meta.dirname, '../..');
const manifest = path => JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));
const companions = ['.', 'packages/react-native', 'packages/react-native-voting', 'packages/voting'];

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
    refused('packages/react-native-voting', native => { native.version = '0.0.0'; }, /packages\/react-native-voting version/);
    refused('packages/react-native-voting', native => { native.peerDependencies['@zcashlabs/zcash.js'] = '0.0.0'; },
      /packages\/react-native-voting peer pin on @zcashlabs\/zcash.js/);
    refused('packages/react-native-voting', native => { native.publishConfig.tag = 'latest'; }, /react-native-voting publishConfig/);
    // The voting build is the same package but for its name: files, codegen, peers and prepack.
    refused('packages/react-native-voting', native => { native.files.pop(); }, /must match packages\/react-native/);
    refused('packages/react-native-voting', native => { native.codegenConfig.name = 'Other'; }, /must match packages\/react-native/);
    refused('packages/react-native-voting', native => { native.scripts.prepack = 'true'; }, /react-native-voting prepack/);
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
  for (const path of ['packages/react-native', 'packages/voting']) {
    assert.equal(readFileSync(join(root, path, 'LICENSE'), 'utf8'), license, path);
  }
  // packages/react-native-voting's LICENSE is packages/react-native's, copied when it is assembled.
  for (const path of ['packages/react-native', 'packages/react-native-voting', 'packages/voting']) {
    assert.equal(manifest(path).license, 'MIT', path);
  }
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
  const tracked = execFileSync('git', ['-C', root, 'ls-files', 'packages/react-native'], { encoding: 'utf8' }).trim().split('\n');
  for (const path of tracked) write(path, readFileSync(join(root, path)));
  write('bindings/Cargo.toml', '[workspace]\n');
  write('licenses/NOTICE', 'notices\n');
  const git = (...args) => execFileSync('git', ['-C', base, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q');
  git('add', 'bindings');
  git('commit', '-q', '-m', 'bindings');
  const revision = git('rev-parse', 'HEAD:bindings');
  write('dist/react-native/build.json', JSON.stringify({ nativeRevision: revision }));
  const header = readFileSync(join(root, 'packages/react-native/include/zakura_native.h'));
  const output = (name, variant, files) => {
    const artifacts = {};
    for (const [path, data] of Object.entries(files)) {
      write(join(name, path), data);
      artifacts[path] = createHash('sha256').update(data).digest('hex');
    }
    write(join(name, 'include/zakura_native.h'), header);
    const targets = [...new Set(Object.keys(files).map(path => path.split('/')[0]))];
    write(join(name, 'native-build.json'), JSON.stringify({ format: 'zakura-native-build/1', abiVersion: 1, revision,
      tree: revision, lockSha256: '0'.repeat(64), androidApi: 24, targets, artifacts,
      ...(variant ? { variant } : {}) }));
    return join(base, name);
  };
  const android = (name, variant) => output(name, variant, Object.fromEntries(['arm64-v8a', 'x86_64'].map(abi =>
    [`android/jniLibs/${abi}/libzcashjs_bindings_native.so`, `${variant} ${abi}`])));
  const ios = (name, variant) => output(name, variant, { 'ios/ZakuraNative.xcframework/Info.plist': `${variant} plist` });
  const wallet = join(base, 'packages/react-native');
  const voting = join(base, 'packages/react-native-voting');
  const receipt = pkg => JSON.parse(readFileSync(join(pkg, 'native-build.json'), 'utf8'));
  return { base, android, ios, wallet, voting, receipt, cleanup: () => rmSync(base, { recursive: true, force: true }) };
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
    assert.equal(readFileSync(join(voting, 'android/src/main/jniLibs/x86_64/libzcashjs_bindings_native.so'), 'utf8'), 'voting x86_64');
    assert.equal(readFileSync(join(voting, 'ios/ZakuraNative.xcframework/Info.plist'), 'utf8'), 'voting plist');
    assert.match(readFileSync(join(voting, 'android/CMakeLists.txt'), 'utf8'),
      /\$\{CMAKE_CURRENT_LIST_DIR\}\/src\/main\/jniLibs\/\$\{ANDROID_ABI\}\/libzcashjs_bindings_native\.so/);
    assert.match(readFileSync(join(voting, 'ZakuraNative.podspec'), 'utf8'), /vendored_frameworks = "ios\/ZakuraNative\.xcframework"/);
    assert.equal(readFileSync(join(voting, 'LICENSE'), 'utf8'), readFileSync(join(root, 'LICENSE'), 'utf8'));
    // npm packs the same files under the same paths as -native.
    const files = packed(voting);
    assert.deepEqual(files, packed(wallet));
    for (const path of ['package.json', 'index.js', 'install.js', 'app.plugin.js', 'native-build.json', 'licenses/NOTICE',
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
