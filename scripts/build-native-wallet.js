// Build and cache the native SDK from bindings/ (the zcashjs-bindings Rust workspace).
// Rust owns native compilation; this script only runs it and verifies the receipt.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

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
  if (requireClean && git('status', '--porcelain', '--untracked-files=no', '--', 'bindings') !== '') {
    throw new Error('bindings/ has uncommitted changes; commit them first so the native build identifies its source');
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
  const { source, revision, sdk: output, cargoCache } = nativeSource();
  if (!existsSync(join(output, 'build.json'))) {
    // This directory is owned by the build; an interrupted attempt has no receipt.
    rmSync(output, { recursive: true, force: true });
    console.error('Building native components from bindings/; the first build takes several minutes.');
    try {
      execFileSync('cargo', ['xtask', 'build', '--output', output, '--cache', cargoCache],
        { cwd: source, stdio: ['inherit', 2, 2] });
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('cargo not found: install Rust (rustup), which reads bindings/rust-toolchain.toml');
      throw error;
    }
  } else {
    console.error('Verifying cached native build.');
  }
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

/**
 * The companion packages publish in lockstep with the SDK: same version and exact
 * peer pins on it. Returns the SDK version.
 */
export function checkCompanionPackages(base = root) {
  const read = path => JSON.parse(readFileSync(join(base, path, 'package.json'), 'utf8'));
  const sdk = read('.');
  for (const [path, peers] of [['packages/react-native', ['@zcashlabs/zcash.js']],
    ['packages/voting', ['@zcashlabs/zcash.js', '@zcashlabs/zcash.js-native']]]) {
    const companion = read(path);
    assert.equal(companion.version, sdk.version, `${path} version must match the SDK`);
    for (const peer of peers) assert.equal(companion.peerDependencies?.[peer], sdk.version, `${path} peer pin on ${peer}`);
  }
  return sdk.version;
}

/**
 * The host build of the native front-end React Native links (tests and the Hermes run),
 * cached per bindings/ tree. `voting: true` builds the voting engine instead
 * (`build-mobile --variant voting`), cached apart.
 */
export function buildMobileHost({ voting = false } = {}) {
  const { source, revision, mobileHost: walletHost, cargoCache } = nativeSource();
  const mobileHost = voting ? `${walletHost}-voting` : walletHost;
  if (!existsSync(join(mobileHost, 'native-build.json'))) {
    rmSync(mobileHost, { recursive: true, force: true });
    execFileSync('cargo', ['xtask', 'build-mobile', '--targets', 'host', '--output', mobileHost, '--cache', cargoCache,
      ...(voting ? ['--variant', 'voting'] : [])], { cwd: source, stdio: ['ignore', 2, 2] });
  }
  verifyMobileBuild(mobileHost, { revision, variant: voting ? 'voting' : 'wallet' });
  return mobileHost;
}

/** Builds (or reuses) the voting engine for browsers and Node (wasm32-wasip1-threads). */
export function buildVotingEngine() {
  const { source, revision, mobileHost, cargoCache } = nativeSource();
  const output = `${mobileHost}-voting-wasi`;
  if (!existsSync(join(output, 'native-build.json'))) {
    rmSync(output, { recursive: true, force: true });
    execFileSync('cargo', ['xtask', 'build-mobile', '--targets', 'wasi', '--variant', 'voting', '--output', output,
      '--cache', cargoCache], { cwd: source, stdio: ['ignore', 2, 2] });
  }
  const receipt = verifyMobileBuild(output, { revision, variant: 'voting' });
  assert.ok(receipt.artifacts['wasi/engine.wasm'], 'voting engine build has no wasi/engine.wasm');
  return join(output, 'wasi/engine.wasm');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { buildNative(); }
  catch (error) {
    console.error(`Native build failed: ${error.message}\nSee docs/api/building-locally.md for prerequisites and cache recovery.`);
    process.exitCode = 1;
  }
}
