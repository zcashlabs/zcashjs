// #107: a retained payment blocks account removal only until it is resolved.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createWalletClient, defineNetwork } from '@zcashlabs/zcash.js';
import { readFixture } from '../support/fixtures.js';

test('an account with an abandoned payment can be removed; an unresolved one says why not (#107)', async t => {
  if (process.platform !== 'linux') return t.skip('persistent wallet storage requires Linux');
  const fixture = JSON.parse(readFixture('nu7/legacy-proposed.json'));
  const path = await mkdtemp(join(tmpdir(), 'account-remove-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, 'wallet.db'), gunzipSync(readFixture('nu7/legacy-proposed.db.gz')), { mode: 0o600 });
  const network = await defineNetwork({ identity: 'account-remove', genesisHash: fixture.genesis,
    parametersFormat: 'zcash-js-network/1', parameters: Buffer.from(fixture.parameters, 'hex') });
  const { operationId, accountId } = fixture.plan;
  const wallet = await createWalletClient('http://127.0.0.1:1', { network,
    storage: { kind: 'node-filesystem', path }, recovery: { mode: 'offline' } });
  try {
    const remove = () => wallet.accounts.remove({ accountId, acknowledge: 'deletes-local-history' });
    await assert.rejects(remove(), error => error.code === 'ACCOUNT_BUSY' && /abandon/.test(error.message));
    assert.ok(await wallet.accounts.get({ accountId }), 'the account is kept');
    assert.equal((await wallet.operations.abandon({ operationId })).phase, 'abandoned');
    await remove();
    assert.equal(await wallet.accounts.get({ accountId }), null);
    // The resolved operation stays readable as history.
    assert.equal((await wallet.operations.get({ operationId })).phase, 'abandoned');
    assert.equal((await wallet.operations.list({ limit: 10 })).items.length, 1);
  } finally { await wallet.close(); }
});
