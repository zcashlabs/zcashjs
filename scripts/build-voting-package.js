// Assemble @zcashlabs/zcash.js-voting-engine (packages/voting-engine): the voting engine
// (wasm32-wasip1-threads) that @zcashlabs/zcash.js-voting/engine loads on Node and in
// browsers. @zcashlabs/zcash.js-voting depends on it; it is a package of its own so that
// only that engine imports it, and React Native bundles never carry it (#391).
//
//   node scripts/build-voting-package.js            builds (or reuses from .cache/native) the engine
//   node scripts/build-voting-package.js OUTPUT     takes an existing build-mobile output
//   node scripts/build-voting-package.js --check    checks the assembled package: its prepack
//
// The engine is a `cargo xtask build-mobile --targets wasi --variant voting` output of the
// committed bindings/, the same revision the SDK pins. Assembling checks its receipt
// (variant voting, that revision, engine.wasm's SHA-256), that every crate in its
// dependency graph has license notices (checkMobileNotices), and that the engine names
// none of the builder's directories (#390), then writes engine.wasm, build.json and the
// third-party notices into the package and checks the result. The prepack only checks
// (that includes the directories), so `npm pack` never runs cargo; outside the
// repository it checks nothing, as the native packages' prepack does.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoBuildPaths, buildVotingEngine, checkCompanionPackages, checkMobileNotices, nativeSource, verifyMobileBuild,
} from './build-native-wallet.js';

const root = resolve(import.meta.dirname, '..');
export const VOTING_ENGINE_PACKAGE = 'packages/voting-engine';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const files = dir => readdirSync(dir, { recursive: true }).filter(name => statSync(join(dir, name)).isFile()).sort();

/** The committed bindings/ revision, which the SDK build (when there is one) must pin. */
function revisionOf(base) {
  checkCompanionPackages(base);
  const { revision } = nativeSource({ root: base, requireClean: false });
  const pin = join(base, 'dist/react-native/build.json');
  if (existsSync(pin)) {
    assert.equal(JSON.parse(readFileSync(pin, 'utf8')).nativeRevision, revision,
      'dist/react-native was built from a different bindings/ revision; rebuild the SDK');
  }
  return revision;
}

/**
 * Checks the assembled package: engine.wasm is the one build.json names (the voting build
 * of the committed bindings/, by SHA-256 and length) naming none of the builder's
 * directories (#390), and licenses/ is the repository's.
 */
export function checkVotingEnginePackage({ base = root } = {}) {
  const revision = revisionOf(base);
  const pkg = join(base, VOTING_ENGINE_PACKAGE);
  const hint = 'assemble it with scripts/build-voting-package.js';
  for (const name of ['engine.wasm', 'build.json']) assert.ok(existsSync(join(pkg, name)), `${VOTING_ENGINE_PACKAGE} has no ${name}; ${hint}`);
  const build = JSON.parse(readFileSync(join(pkg, 'build.json'), 'utf8'));
  assert.equal(build.nativeRevision, revision, `${VOTING_ENGINE_PACKAGE} holds an engine of another bindings/ revision; ${hint}`);
  assert.equal(build.variant, 'voting', `${VOTING_ENGINE_PACKAGE}/build.json variant`);
  const bytes = readFileSync(join(pkg, 'engine.wasm'));
  assert.equal(build.engine?.file, 'engine.wasm', `${VOTING_ENGINE_PACKAGE}/build.json engine file`);
  assert.equal(bytes.length, build.engine.bytes, `${VOTING_ENGINE_PACKAGE}/engine.wasm length`);
  assert.equal(sha(bytes), build.engine.sha256, `${VOTING_ENGINE_PACKAGE}/engine.wasm checksum`);
  assertNoBuildPaths(join(pkg, 'engine.wasm'), `${VOTING_ENGINE_PACKAGE}/engine.wasm`);
  assert.ok(existsSync(join(pkg, 'licenses')), `${VOTING_ENGINE_PACKAGE} has no licenses/; ${hint}`);
  const notices = files(join(base, 'licenses'));
  assert.deepEqual(files(join(pkg, 'licenses')), notices, `${VOTING_ENGINE_PACKAGE}/licenses must hold the repository's licenses/`);
  for (const name of notices) {
    assert.ok(readFileSync(join(pkg, 'licenses', name)).equals(readFileSync(join(base, 'licenses', name))),
      `${VOTING_ENGINE_PACKAGE}/licenses/${name} differs from the repository's licenses/${name}`);
  }
  return { revision, ...build.engine };
}

/**
 * Assembles the package from `output`, a build-mobile output (by default the one
 * buildVotingEngine builds or reuses). `notices` checks the build's dependency graph
 * against the license inventory (checkMobileNotices, which runs `cargo tree`).
 */
export function buildVotingPackage({ base = root, output: given, notices = checkMobileNotices } = {}) {
  const revision = revisionOf(base);
  const output = given ? resolve(given) : dirname(dirname(buildVotingEngine()));
  const receipt = verifyMobileBuild(output, { revision, variant: 'voting' });
  assert.deepEqual(Object.keys(receipt.artifacts), ['wasi/engine.wasm'], 'expected a WASI-only voting engine build');
  // buildVotingEngine checked its own build; a given output is checked here.
  if (given) notices(nativeSource({ root: base, requireClean: false }), receipt, { voting: true, base });

  // Hash the bytes written, not the file verified a moment ago.
  const pkg = join(base, VOTING_ENGINE_PACKAGE);
  const bytes = readFileSync(join(output, 'wasi/engine.wasm'));
  assert.equal(sha(bytes), receipt.artifacts['wasi/engine.wasm'], `${output}: engine.wasm checksum`);
  assertNoBuildPaths(join(output, 'wasi/engine.wasm'));
  writeFileSync(join(pkg, 'engine.wasm'), bytes);
  writeFileSync(join(pkg, 'build.json'), `${JSON.stringify({
    nativeRevision: revision,
    variant: 'voting',
    engine: { file: 'engine.wasm', bytes: bytes.length, sha256: sha(bytes) },
  }, null, 2)}\n`);
  rmSync(join(pkg, 'licenses'), { recursive: true, force: true });
  cpSync(join(base, 'licenses'), join(pkg, 'licenses'), { recursive: true });
  const checked = checkVotingEnginePackage({ base });
  console.error(`voting engine ${revision.slice(0, 12)}: ${bytes.length} bytes in ${relative(base, pkg)}`);
  return checked;
}

// The path as run, resolved as Node resolves the module's own URL: through symlinks (macOS's /var
// is /private/var), or the script would silently do nothing (#453).
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    assert.ok(args.length <= 1, 'usage: node scripts/build-voting-package.js [VOTING_WASI_BUILD_OUTPUT | --check]');
    if (args[0] === '--check') {
      const { revision, bytes } = checkVotingEnginePackage();
      console.error(`@zcashlabs/zcash.js-voting-engine: packing the voting engine of bindings/ ${revision} (${bytes} bytes)`);
    } else {
      buildVotingPackage({ output: args[0] });
    }
  } catch (error) {
    console.error(`@zcashlabs/zcash.js-voting-engine cannot be packed: ${String(error?.message ?? error).split('\n')[0]}`);
    process.exitCode = 1;
  }
}
