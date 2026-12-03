import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkCompanionPackages, verifyMobileBuild } from '../../scripts/build-native-wallet.js';

const root = resolve(import.meta.dirname, '../..');
const manifest = path => JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));

test('a companion peer pin on another SDK version is refused', () => {
  const copy = mkdtempSync(join(tmpdir(), 'zcash-companions-'));
  try {
    for (const path of ['.', 'packages/react-native', 'packages/voting']) {
      mkdirSync(join(copy, path), { recursive: true });
      writeFileSync(join(copy, path, 'package.json'), JSON.stringify(manifest(path)));
    }
    const voting = manifest('packages/voting');
    voting.peerDependencies['@zcashlabs/zcash.js-native'] = '0.0.0';
    writeFileSync(join(copy, 'packages/voting/package.json'), JSON.stringify(voting));
    assert.throws(() => checkCompanionPackages(copy), /packages\/voting peer pin on @zcashlabs\/zcash.js-native/);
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
    assert.equal(manifest(path).license, 'MIT', path);
  }
});
