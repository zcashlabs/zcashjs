// Assemble packages/voting (@zcashlabs/zcash.js-voting) for publication: the WASI voting
// engine (engine.wasm, for Node and browsers), its build receipt and the third-party
// notices. The engine comes from a `cargo xtask build-mobile --targets wasi --variant
// voting` output of the committed bindings/, the same source as packages/voting/engine's
// glue and the SDK's native pin.
//
//   node scripts/build-voting-package.js [VOTING_WASI_BUILD_OUTPUT]
//
// With no output, the engine is built (or reused from .cache/native) by buildVotingEngine().
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildVotingEngine, checkCompanionPackages, nativeSource, verifyMobileBuild } from './build-native-wallet.js';
import { checkVotingPackage } from './check-voting-package.js';

assert.ok(process.argv.length <= 3, 'usage: node scripts/build-voting-package.js [VOTING_WASI_BUILD_OUTPUT]');
const root = resolve(import.meta.dirname, '..');
const pkg = join(root, 'packages/voting');
const version = checkCompanionPackages(root);
const { revision } = nativeSource({ requireClean: false });
const pin = join(root, 'dist/react-native/build.json');
if (existsSync(pin)) {
  assert.equal(JSON.parse(readFileSync(pin, 'utf8')).nativeRevision, revision,
    'dist/react-native was built from a different bindings/ revision; rebuild the SDK');
}
const output = process.argv[2] ? resolve(process.argv[2]) : dirname(dirname(buildVotingEngine()));
const receipt = verifyMobileBuild(output, { revision, variant: 'voting' });
assert.deepEqual(Object.keys(receipt.artifacts), ['wasi/engine.wasm'], 'expected a WASI-only voting engine build');

for (const name of ['engine.wasm', 'native-build.json', 'licenses']) rmSync(join(pkg, name), { recursive: true, force: true });
cpSync(join(output, 'wasi/engine.wasm'), join(pkg, 'engine.wasm'));
cpSync(join(output, 'native-build.json'), join(pkg, 'native-build.json'));
cpSync(join(root, 'licenses'), join(pkg, 'licenses'), { recursive: true });
// The prepack guard, on what was just assembled.
checkVotingPackage(root);
const size = statSync(join(pkg, 'engine.wasm')).size;
console.error(`@zcashlabs/zcash.js-voting ${version}: engine.wasm (${(size / 1048576).toFixed(1)} MiB) from ${revision}`);
