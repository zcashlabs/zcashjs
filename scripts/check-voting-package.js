// The guard packages/voting runs before `npm pack` and `npm publish`: engine.wasm is
// present and is the one its native-build.json lists, from a voting build of the
// committed bindings/. Build the package with scripts/build-voting-package.js.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCompanionPackages, nativeSource } from './build-native-wallet.js';

export function checkVotingPackage(base = resolve(import.meta.dirname, '..')) {
  const pkg = join(base, 'packages/voting');
  const hint = 'build it with scripts/build-voting-package.js';
  checkCompanionPackages(base);
  for (const name of ['engine.wasm', 'native-build.json']) assert.ok(existsSync(join(pkg, name)), `packages/voting has no ${name}; ${hint}`);
  const receipt = JSON.parse(readFileSync(join(pkg, 'native-build.json'), 'utf8'));
  assert.equal(receipt.format, 'zakura-native-build/1', 'packages/voting receipt format');
  assert.equal(receipt.variant, 'voting', `packages/voting holds a ${receipt.variant ?? 'wallet'} build; ${hint}`);
  assert.equal(receipt.revision, nativeSource({ root: base, requireClean: false }).revision,
    `packages/voting/engine.wasm comes from another bindings/ revision; ${hint}`);
  assert.equal(createHash('sha256').update(readFileSync(join(pkg, 'engine.wasm'))).digest('hex'), receipt.artifacts?.['wasi/engine.wasm'],
    'packages/voting/engine.wasm checksum');
  return receipt;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { checkVotingPackage(); }
  catch (error) {
    console.error(`@zcashlabs/zcash.js-voting cannot be packed: ${error.message}`);
    process.exitCode = 1;
  }
}
