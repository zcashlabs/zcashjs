// Bundle the voting engine (wasm32-wasip1-threads) into packages/voting, so Node and
// browser apps get it from npm instead of building bindings/. Runs as the voting
// package's prepack, which fails rather than pack an engine that does not check out.
//
//   node scripts/build-voting-package.js [VOTING_WASI_BUILD_OUTPUT]
//
// The engine is a `cargo xtask build-mobile --targets wasi --variant voting` output of the
// committed bindings/, the same revision the SDK pins: the given output, or the one
// buildVotingEngine() builds (or reuses from .cache/native). Its receipt is checked
// (variant voting, that revision, engine.wasm's SHA-256), and the engine must name none of
// the builder's directories (#390), before engine/engine.wasm,
// engine/build.json and the third-party notices are copied into the package.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertNoBuildPaths, buildVotingEngine, checkCompanionPackages, nativeSource, verifyMobileBuild } from './build-native-wallet.js';

const root = resolve(import.meta.dirname, '..');
const pkg = join(root, 'packages/voting');

function buildVotingPackage(given) {
  checkCompanionPackages(root);
  const { revision } = nativeSource({ requireClean: false });
  const pin = join(root, 'dist/react-native/build.json');
  if (existsSync(pin)) {
    assert.equal(JSON.parse(readFileSync(pin, 'utf8')).nativeRevision, revision,
      'dist/react-native was built from a different bindings/ revision; rebuild the SDK');
  }
  const output = given ? resolve(given) : dirname(dirname(buildVotingEngine()));
  const receipt = verifyMobileBuild(output, { revision, variant: 'voting' });
  assert.deepEqual(Object.keys(receipt.artifacts), ['wasi/engine.wasm'], 'expected a WASI-only voting engine build');

  // Hash the bytes written, not the file verified a moment ago.
  const bytes = readFileSync(join(output, 'wasi/engine.wasm'));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha256, receipt.artifacts['wasi/engine.wasm'], `${output}: engine.wasm checksum`);
  assertNoBuildPaths(join(output, 'wasi/engine.wasm'));
  writeFileSync(join(pkg, 'engine/engine.wasm'), bytes);
  writeFileSync(join(pkg, 'engine/build.json'), `${JSON.stringify({
    nativeRevision: revision,
    variant: 'voting',
    engine: { file: 'engine.wasm', bytes: bytes.length, sha256 },
  }, null, 2)}\n`);
  rmSync(join(pkg, 'licenses'), { recursive: true, force: true });
  cpSync(join(root, 'licenses'), join(pkg, 'licenses'), { recursive: true });
  console.error(`voting engine ${revision.slice(0, 12)}: ${bytes.length} bytes`);
}

try {
  assert.ok(process.argv.length <= 3, 'usage: node scripts/build-voting-package.js [VOTING_WASI_BUILD_OUTPUT]');
  buildVotingPackage(process.argv[2]);
} catch (error) {
  console.error(`@zcashlabs/zcash.js-voting cannot be packed: ${error.message}`);
  process.exitCode = 1;
}
