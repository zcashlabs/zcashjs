// Copy the Sapling proving parameters into packages/sapling-params, so offline and
// air-gapped wallets get them from npm (#275). Runs as the package's prepack, which fails
// rather than pack files or hashes that do not match the SDK's pins.
//
//   node scripts/build-sapling-params-package.js [BASE]
//
// The files come from BASE/.cache/proving (fetched once from download.z.cash, checked
// against the SHA-256 and BLAKE2b-512 pins in src/wallet/proving-assets.ts). The
// package's index.js and SHA256SUMS must carry the same SHA-256s and lengths; the
// parameters' provenance and license notices are copied from licenses/.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkCompanionPackages } from './build-native-wallet.js';
import { ensureSaplingParameters, saplingPins, verifySaplingFile } from './sapling-params.js';

export const SAPLING_PARAMS_NOTICES = ['SAPLING-PARAMETERS.md', 'SAPLING-PARAMETERS-MIT.txt', 'SAPLING-PARAMETERS-APACHE.txt'];

/** The package's own pins (index.js and SHA256SUMS) against the SDK's. */
export async function checkSaplingParamsPins(base) {
  const pkg = join(base, 'packages/sapling-params');
  const pins = saplingPins(base);
  const { saplingParams } = await import(`${pathToFileURL(join(pkg, 'index.js')).href}?check=${Date.now()}`);
  assert.deepEqual(Object.keys(saplingParams.files), pins.map(pin => pin.assetId), 'packages/sapling-params/index.js files');
  for (const pin of pins) {
    const file = saplingParams.files[pin.assetId];
    assert.equal(file.sha256, pin.sha256, `packages/sapling-params/index.js sha256 of ${pin.assetId}`);
    assert.equal(file.byteLength, pin.byteLength, `packages/sapling-params/index.js byteLength of ${pin.assetId}`);
    // index.js's import.meta.url is its real path: compare through symlinks (#453).
    assert.equal(file.url.href, pathToFileURL(join(realpathSync(pkg), pin.assetId)).href, `packages/sapling-params/index.js url of ${pin.assetId}`);
  }
  assert.equal(readFileSync(join(pkg, 'SHA256SUMS'), 'utf8'), pins.map(pin => `${pin.sha256}  ${pin.assetId}\n`).join(''),
    'packages/sapling-params/SHA256SUMS');
  return pins;
}

export async function buildSaplingParamsPackage(base) {
  checkCompanionPackages(base);
  const pins = await checkSaplingParamsPins(base);
  const pkg = join(base, 'packages/sapling-params');
  const proving = ensureSaplingParameters(base);
  for (const pin of pins) {
    // Hash the bytes written, not the file verified a moment ago.
    const bytes = verifySaplingFile(join(proving, pin.assetId), pin);
    writeFileSync(join(pkg, pin.assetId), bytes);
    assert.equal(createHash('sha256').update(readFileSync(join(pkg, pin.assetId))).digest('hex'), pin.sha256,
      `packages/sapling-params/${pin.assetId}`);
  }
  rmSync(join(pkg, 'licenses'), { recursive: true, force: true });
  mkdirSync(join(pkg, 'licenses'));
  for (const name of SAPLING_PARAMS_NOTICES) cpSync(join(base, 'licenses', name), join(pkg, 'licenses', name));
  console.error(`Sapling parameters: ${pins.map(pin => `${pin.assetId} ${pin.byteLength} bytes`).join(', ')}`);
}

// Through symlinks, as Node resolves the module's own path (#453).
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === import.meta.filename) {
  try {
    assert.ok(process.argv.length <= 3, 'usage: node scripts/build-sapling-params-package.js [BASE]');
    await buildSaplingParamsPackage(resolve(process.argv[2] ?? join(import.meta.dirname, '..')));
  } catch (error) {
    console.error(`@zcashlabs/zcash.js-sapling-params cannot be packed: ${error.message.split('\n')[0]}`);
    process.exitCode = 1;
  }
}
