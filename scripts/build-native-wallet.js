// Build and cache the native SDK from bindings/ (the zcashjs-bindings Rust workspace).
// Rust owns native compilation; this script only runs it and verifies the receipt.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeNotices } from '../bindings/runtime/notices.mjs';
import { acquireLock } from './build-lock.js';

const root = resolve(import.meta.dirname, '..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * Runs `build` unless `output` has its receipt; an interrupted attempt has none and is
 * removed first. Builds of one bindings/ revision take turns, since each removes and
 * rebuilds an output another may be writing. Returns whether it built.
 */
function buildOnce({ cache, revision }, output, receipt, build) {
  const release = acquireLock(join(cache, revision, 'build.lock'), `bindings/ ${revision}`);
  try {
    if (existsSync(join(output, receipt))) return false;
    rmSync(output, { recursive: true, force: true });
    build();
    return true;
  } finally { release(); }
}

/**
 * The committed bindings/ source and its cache locations. The identity is the git tree
 * of bindings/, so commits that touch only JavaScript reuse the cached native build.
 * Uncommitted changes under bindings/ are refused: a receipt must name its source.
 */
export function nativeSource({ requireClean = true, root: base = root } = {}) {
  const source = join(base, 'bindings');
  const git = (...args) => execFileSync('git', ['-C', base, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let revision;
  try { revision = git('rev-parse', 'HEAD:bindings'); }
  catch { throw new Error('bindings/ is not committed in this checkout'); }
  if (requireClean && git('status', '--porcelain', '--untracked-files=no', '--', 'bindings', ...runtimeNotices.map(name => 'licenses/' + name)) !== '') {
    throw new Error('bindings/ or its notices have uncommitted changes; commit them first so the native build identifies its source');
  }
  const cache = join(base, '.cache/native');
  return { source, revision, cache, cargoCache: join(cache, 'cache'), sdk: join(cache, revision, 'sdk'),
    mobileHost: join(cache, revision, 'mobile-host') };
}
export function verifyNativeBuild(output, revision) {
  assert.match(revision, /^[a-f0-9]{40}$/);
  const receipt = JSON.parse(readFileSync(join(output, 'build.json')));
  assert.equal(receipt.format, 'zcash-js-native-build/1');
  assert.equal(receipt.complete, true, 'incomplete native build');
  assert.equal(receipt.revision, revision, 'stale native revision');
  const verify = (directory, artifacts) => {
    assert.ok(artifacts && Object.keys(artifacts).length, 'missing native artifact inventory');
    for (const [name, hash] of Object.entries(artifacts)) {
      assert.ok(!name.includes('..') && !name.startsWith('/'), 'invalid native artifact path');
      assert.equal(sha(readFileSync(join(directory, name))), hash, `native artifact checksum: ${name}`);
    }
  };
  verify(join(output, 'bundle'), receipt.artifacts);
  verify(join(output, 'primitive'), receipt.primitiveArtifacts);
  for (const name of ['lightwire', 'transparent-address']) {
    const bytes = readFileSync(join(output, name, 'receipt.json'));
    assert.equal(sha(bytes), receipt.codecs[name], `native codec receipt: ${name}`);
    const codec = JSON.parse(bytes);
    assert.equal(codec.status, 'built', `incomplete codec: ${name}`);
    verify(join(output, name), codec.artifacts);
  }
  return receipt;
}

export function buildNative() {
  const native = nativeSource(), { source, revision, sdk: output, cargoCache } = native;
  const built = buildOnce(native, output, 'build.json', () => {
    console.error('Building native components from bindings/; the first build takes several minutes.');
    try {
      execFileSync('cargo', ['xtask', 'build', '--output', output, '--cache', cargoCache],
        { cwd: source, stdio: ['inherit', 2, 2] });
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('cargo not found: install Rust (rustup), which reads bindings/rust-toolchain.toml');
      throw error;
    }
  });
  if (!built) console.error('Verifying cached native build.');
  const receipt = verifyNativeBuild(output, revision);
  assert.equal(receipt.tree, revision, 'native source tree');
  assert.equal(receipt.lockSha256, sha(readFileSync(join(source, 'Cargo.lock'))), 'native dependency lock');
  return { source, output, revision };
}

/**
 * Verifies a `cargo xtask build-mobile` output against its native-build.json receipt:
 * format, ABI, the expected bindings/ revision and variant (`wallet` or `voting`), and
 * every listed artifact's SHA-256. Returns the receipt.
 */
export function verifyMobileBuild(output, { revision, variant }) {
  const receipt = JSON.parse(readFileSync(join(output, 'native-build.json'), 'utf8'));
  assert.equal(receipt.format, 'zakura-native-build/1', `${output}: native build receipt format`);
  assert.equal(receipt.abiVersion, 1, `${output}: native ABI version`);
  assert.equal(receipt.revision, revision, `${output}: native build revision ${receipt.revision} is not the committed bindings/ ${revision}`);
  // Receipts from before the voting variant carry none: those are wallet builds.
  assert.equal(receipt.variant ?? 'wallet', variant, `${output}: native build variant`);
  assert.ok(receipt.artifacts && Object.keys(receipt.artifacts).length, `${output}: missing native artifact inventory`);
  for (const [name, hash] of Object.entries(receipt.artifacts)) {
    assert.ok(!name.split('/').includes('..') && !name.startsWith('/'), `${output}: invalid native artifact path ${name}`);
    assert.equal(sha(readFileSync(join(output, name))), hash, `${output}: native artifact checksum: ${name}`);
  }
  return receipt;
}

// What marks a builder's directory in a shipped file: a home directory on Linux or macOS,
// or Cargo's or rustup's default home anywhere. build-mobile maps them to fixed names
// (/source, /cargo, /rustup, ~), so none is left in what the packages ship (#390).
export const BUILD_PATH_MARKERS = ['/home/', '/Users/', '.cargo/', '.rustup/'];

/**
 * The builder's directories a shipped file names (#390): each BUILD_PATH_MARKERS entry
 * found in `bytes`, with its count and the first string that holds it. Empty when none.
 */
export function buildPaths(bytes) {
  const found = [];
  for (const marker of BUILD_PATH_MARKERS) {
    let count = 0, first = -1;
    for (let at = bytes.indexOf(marker); at !== -1; at = bytes.indexOf(marker, at + 1)) {
      if (first === -1) first = at;
      count++;
    }
    if (!count) continue;
    const printable = byte => byte > 0x20 && byte < 0x7f;
    let start = first, end = first;
    while (start > 0 && printable(bytes[start - 1])) start--;
    while (end < bytes.length && printable(bytes[end]) && end - start < 160) end++;
    found.push({ marker, count, example: bytes.subarray(start, end).toString('latin1') });
  }
  return found;
}

/** Fails when the shipped file at `path` names the builder's directories (#390). */
export function assertNoBuildPaths(path, label = path) {
  const found = buildPaths(readFileSync(path));
  assert.ok(!found.length, `${label} names the build machine's directories, which every app that ships it would leak (#390): `
    + found.map(({ marker, count, example }) => `${count} × "${marker}" (such as ${example})`).join('; ')
    + '; rebuild it with a build-mobile that maps them to fixed names');
}

// The other platform's glue that a package for one platform leaves out of
// packages/react-native's `files` (#292): Android's Gradle and CMake builds and Java
// module, or iOS's podspec and Objective-C++ (with the privacy manifest). cpp/,
// include/ and the JavaScript are shared.
export const PLATFORM_GLUE = {
  android: ['android/build.gradle', 'android/CMakeLists.txt', 'android/src'],
  ios: ['ZakuraNative.podspec', 'ios'],
};

/**
 * packages/react-native's manifest as a package for one platform has it: `files` without
 * the other platform's glue and `codegenConfig` without its section, so the other
 * platform's codegen never sees the package (no duplicate iOS module provider beside
 * -native-ios, #292).
 */
export function platformManifest(manifest, platform = 'all') {
  if (platform === 'all') return manifest;
  assert.ok(Object.hasOwn(PLATFORM_GLUE, platform), `unknown platform ${platform}`);
  const other = platform === 'android' ? 'ios' : 'android';
  const { [other]: _, ...codegenConfig } = manifest.codegenConfig ?? {};
  return { ...manifest, files: manifest.files.filter(entry => !PLATFORM_GLUE[other].includes(entry)), codegenConfig };
}

/**
 * The companion packages publish in lockstep with the SDK: same version, registry and
 * tag, and exact peer pins on it; the SDK's optional peers on the native packages, and
 * the voting package's on the voting builds, pin the same version, as does the voting
 * package's dependency on its engine. The six native packages (the wallet and its voting build, each for
 * both platforms or for one: packages/react-native[-voting][-android|-ios]) are
 * assembled from packages/react-native's sources: everything but their name,
 * description, repository directory and prepack flags matches, except that a package for
 * one platform leaves out the other's files and codegen (platformManifest). Returns the
 * SDK version.
 */
export function checkCompanionPackages(base = root) {
  const read = path => JSON.parse(readFileSync(join(base, path, 'package.json'), 'utf8'));
  const sdk = read('.');
  const natives = ['', '-voting'].flatMap(variant => ['', '-android', '-ios'].map(platform => ({
    dir: `packages/react-native${variant}${platform}`, name: `@zcashlabs/zcash.js-native${variant}${platform}`,
    flags: `${variant && ' --variant voting'}${platform && ` --platform ${platform.slice(1)}`}`, platform: platform.slice(1) || 'all',
  })));
  const votingNatives = natives.filter(({ name }) => name.includes('-voting')).map(({ name }) => name);
  // The voting engine for Node and browsers: a dependency of the voting package at the
  // same version, so every install has it (#391).
  assert.equal(read('packages/voting-engine').name, '@zcashlabs/zcash.js-voting-engine', 'packages/voting-engine name');
  assert.deepEqual(read('packages/voting').dependencies, { '@zcashlabs/zcash.js-voting-engine': sdk.version },
    'packages/voting depends on exactly @zcashlabs/zcash.js-voting-engine, at its own version');
  for (const [path, peers] of [...natives.map(({ dir }) => [dir, ['@zcashlabs/zcash.js']]),
    ['packages/voting', ['@zcashlabs/zcash.js', ...votingNatives]], ['packages/voting-engine', []],
    ['packages/sapling-params', ['@zcashlabs/zcash.js']]]) {
    const companion = read(path);
    assert.equal(companion.version, sdk.version, `${path} version must match the SDK`);
    assert.deepEqual(companion.publishConfig, sdk.publishConfig, `${path} publishConfig must match the SDK`);
    for (const peer of peers) assert.equal(companion.peerDependencies?.[peer], sdk.version, `${path} peer pin on ${peer}`);
  }
  // React Native loads whichever native package the app has: optional peers.
  for (const [manifest, peers, label] of [[sdk, natives.map(({ name }) => name), "the SDK's"],
    [read('packages/voting'), votingNatives, "packages/voting's"]]) {
    for (const peer of peers) {
      assert.equal(manifest.peerDependencies?.[peer], sdk.version, `${label} peer pin on ${peer}`);
      assert.equal(manifest.peerDependenciesMeta?.[peer]?.optional, true, `${label} peer on ${peer} must be optional`);
    }
  }
  const [source, ...copies] = natives.map(({ dir }) => [dir, read(dir)]);
  const shared = manifest => Object.fromEntries(Object.entries(manifest)
    .filter(([key]) => !['name', 'description', 'repository', 'scripts'].includes(key)));
  for (const [index, [dir, manifest]] of copies.entries()) {
    const { name, flags, platform } = natives[index + 1];
    assert.equal(manifest.name, name, `${dir} name`);
    assert.deepEqual(shared(manifest), shared(platformManifest(source[1], platform)),
      `${dir}/package.json must match packages/react-native${platform === 'all' ? '' : ` for ${platform} only`}`);
    assert.deepEqual(manifest.repository, { ...source[1].repository, directory: dir }, `${dir} repository`);
    assert.deepEqual(manifest.scripts, { ...source[1].scripts, prepack: `${source[1].scripts.prepack}${flags}` }, `${dir} prepack`);
  }
  // Each variant's symbols package (#291): in lockstep, with packages/react-native's
  // license and prepack launcher, and no dependency on or from anything.
  const symbols = ['', '-voting'].map(variant => ({ dir: `packages/react-native${variant}-symbols`,
    name: `@zcashlabs/zcash.js-native${variant}-symbols`, flags: ` --symbols${variant && ' --variant voting'}` }));
  const [symbolsSource] = symbols.map(({ dir }) => read(dir));
  for (const { dir, name, flags } of symbols) {
    const manifest = read(dir);
    assert.equal(manifest.name, name, `${dir} name`);
    assert.equal(manifest.version, sdk.version, `${dir} version must match the SDK`);
    assert.deepEqual(manifest.publishConfig, sdk.publishConfig, `${dir} publishConfig must match the SDK`);
    assert.equal(manifest.license, source[1].license, `${dir} license must match packages/react-native`);
    assert.deepEqual(manifest.repository, { ...source[1].repository, directory: dir }, `${dir} repository`);
    assert.deepEqual(manifest.scripts, { prepack: `${source[1].scripts.prepack}${flags}` }, `${dir} prepack`);
    for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies', 'main', 'react-native']) {
      assert.ok(!Object.hasOwn(manifest, key), `${dir} must not have ${key}: an app never installs it`);
    }
    assert.deepEqual(shared(manifest), shared(symbolsSource), `${dir}/package.json must match packages/react-native-symbols`);
  }
  for (const [dir, manifest] of [['.', sdk], ...natives.map(({ dir }) => [dir, read(dir)]), ['packages/voting', read('packages/voting')],
    ['packages/voting-engine', read('packages/voting-engine')]]) {
    for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      for (const { name } of symbols) assert.ok(!manifest[key]?.[name], `${dir} must not depend on ${name}`);
    }
  }
  return sdk.version;
}

/**
 * The host build of the native front-end React Native links (tests and the Hermes run),
 * cached per bindings/ tree. `voting: true` builds the voting engine instead
 * (`build-mobile --variant voting`), cached apart.
 */
export function buildMobileHost({ voting = false } = {}) {
  const native = nativeSource(), { source, revision, mobileHost: walletHost, cargoCache } = native;
  const mobileHost = voting ? `${walletHost}-voting` : walletHost;
  buildOnce(native, mobileHost, 'native-build.json', () => {
    execFileSync('cargo', ['xtask', 'build-mobile', '--targets', 'host', '--output', mobileHost, '--cache', cargoCache,
      ...(voting ? ['--variant', 'voting'] : [])], { cwd: source, stdio: ['ignore', 2, 2] });
  });
  const receipt = verifyMobileBuild(mobileHost, { revision, variant: voting ? 'voting' : 'wallet' });
  checkMobileNotices(native, receipt, { voting });
  return mobileHost;
}

/**
 * The lines of a `cargo tree --prefix none -f {p}` listing that `cargo xtask build-mobile`
 * digests into `dependencyGraphSha256` (`graph_digest` in bindings/xtask/src/mobile.rs):
 * sorted, unique, without the `(*)` repeat marks, and with a path crate's absolute
 * directory under `source` (bindings/) made relative to it, so a build verifies from any
 * checkout of the same source (#363).
 */
export function dependencyGraphLines(tree, source) {
  const roots = [...new Set([source, ...(existsSync(source) ? [realpathSync(source)] : [])])];
  return [...new Set(tree.replace(/\n$/, '').split('\n').map(line => roots.reduce((line, dir) =>
    line.replaceAll(`(${dir}/`, '(').replaceAll(`(${dir})`, '(.)'), line.replace(/( \(\*\))+$/, ''))))].sort();
}

/** A `cargo tree -f {p}` origin naming a path crate rather than a registry or git package. */
const isPathCrate = origin => origin !== '' && origin !== 'proc-macro' && !origin.includes('://');

/** The native library's dependency graph from `source` (bindings/), as dependencyGraphLines has it. */
export function dependencyGraph(source, { voting = false } = {}) {
  const tree = execFileSync('cargo', ['tree', '--locked', '-p', 'zcashjs-bindings-native', '-e', 'normal,build',
    '--target', 'all', '--prefix', 'none', '-f', '{p}', ...(voting ? ['--features', 'voting'] : [])],
  { cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 2] });
  return dependencyGraphLines(tree, source);
}

/**
 * Every third-party package of a mobile build's dependency graph has notices in
 * licenses/native-sources.json from the same source: the registry archive's checksum, or
 * for a git dependency its locked revision. The graph is the one `cargo xtask
 * build-mobile` digests into the receipt (all targets, so WASI and host-only crates too),
 * and its digest must match the receipt's. The SDK and its companion packages ship the
 * same root licenses/ inventory.
 */
export function checkMobileNotices({ source }, receipt, { voting = false, base = root } = {}) {
  const variant = voting ? 'voting' : 'wallet';
  const lines = dependencyGraph(source, { voting });
  assert.equal(sha(lines.join('\n')), receipt.dependencyGraphSha256, `${variant} dependency graph is not the one the build receipt names`);
  const lock = readFileSync(join(source, 'Cargo.lock'), 'utf8').split('[[package]]').slice(1).map(block =>
    Object.fromEntries([...block.matchAll(/^(name|version|source|checksum) = "([^"]*)"$/gm)].map(([, key, value]) => [key, value])));
  // A supplied build can skip nativeSource's clean-tree check. Verify the shipped
  // inventory against the committed bytes even on that path.
  for (const name of ['NATIVE.txt', 'native-sources.json']) {
    const committed = execFileSync('git', ['-C', base, 'show', `HEAD:licenses/${name}`],
      { maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
    assert.ok(readFileSync(join(base, 'licenses', name)).equals(committed), `licenses/${name} differs from HEAD`);
  }
  const notices = JSON.parse(readFileSync(join(base, 'licenses/native-sources.json'), 'utf8')).packages;
  for (const line of lines) {
    const [, name, version, origin = ''] = line.match(/^(\S+) v(\S+)(?: \(([^)]*)\))?/);
    if (isPathCrate(origin)) continue; // this repository's own source (a workspace or path crate)
    const locked = lock.find(item => item.name === name && item.version === version && item.source);
    assert.ok(locked, `${name}@${version} is not in Cargo.lock`);
    const notice = notices.find(item => item.name === name && item.version === version);
    assert.ok(notice?.notices.length, `missing dependency notices: ${name}@${version} (${variant} graph)`);
    if (locked.source.startsWith('git+')) {
      assert.ok(notice.revision && locked.source.slice(4).split(/[?#]/)[0] === notice.source && locked.source.endsWith(`#${notice.revision}`),
        `notice provenance: ${name}@${version} is locked to ${locked.source}`);
    } else {
      assert.equal(notice.archiveSha256, locked.checksum, `notice provenance: ${name}@${version}`);
    }
  }
}

/** Builds (or reuses) the voting engine for browsers and Node (wasm32-wasip1-threads). */
export function buildVotingEngine() {
  const native = nativeSource(), { source, revision, mobileHost, cargoCache } = native;
  const output = `${mobileHost}-voting-wasi`;
  buildOnce(native, output, 'native-build.json', () => {
    execFileSync('cargo', ['xtask', 'build-mobile', '--targets', 'wasi', '--variant', 'voting', '--output', output,
      '--cache', cargoCache], { cwd: source, stdio: ['ignore', 2, 2] });
  });
  const receipt = verifyMobileBuild(output, { revision, variant: 'voting' });
  checkMobileNotices(native, receipt, { voting: true });
  assert.ok(receipt.artifacts['wasi/engine.wasm'], 'voting engine build has no wasi/engine.wasm');
  return join(output, 'wasi/engine.wasm');
}

// The path as run, resolved as Node resolves the module's own URL: through symlinks (macOS's /var
// is /private/var), or the script would silently do nothing (#453).
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try { buildNative(); }
  catch (error) {
    console.error(`Native build failed: ${error.message}\nSee docs/api/building-locally.md for prerequisites and cache recovery.`);
    process.exitCode = 1;
  }
}
