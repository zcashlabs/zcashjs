// #97: a damaged wallet file is storage damage (restore or rebuild), not a migration.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWalletClient, defineNetwork } from '@zcashlabs/zcash.js';

test('damaged Node wallet files report STORAGE_ERROR and recover once repaired (#97)', async t => {
  if (process.platform !== 'linux') return t.skip('persistent wallet storage requires Linux');
  const root = await mkdtemp(join(tmpdir(), 'zcash-damaged-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const network = await defineNetwork({ identity: 'damaged-test', genesisHash: '04'.repeat(32),
    parametersFormat: 'zcash-js-network/1', parameters: new TextEncoder().encode('{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}') });
  const open = path => createWalletClient('https://offline.invalid', { network, storage: { kind: 'node-filesystem', path } });
  const path = join(root, 'wallet');
  await (await open(path)).close();
  const original = await readFile(join(path, 'wallet.db'));
  for (const [kind, bytes] of [
    ['garbage', crypto.randomBytes(original.length)],
    ['truncated', original.subarray(0, Math.floor(original.length / 2) + 100)],
  ]) {
    await writeFile(join(path, 'wallet.db'), bytes);
    await assert.rejects(open(path), error => error.code === 'STORAGE_ERROR', kind);
    await writeFile(join(path, 'wallet.db'), original);
    await (await open(path)).close();
  }
  // A file that is not a wallet at all, in a fresh directory.
  const other = join(root, 'other');
  await mkdir(other);
  await writeFile(join(other, 'wallet.db'), Buffer.from('not a database'.repeat(400)));
  await assert.rejects(open(other), { code: 'STORAGE_ERROR' });
});
