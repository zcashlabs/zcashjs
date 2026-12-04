import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createWalletClient, defineNetwork } from '@zcashlabs/zcash.js';

test('endpoint wallet defaults open the bundled engine without contacting the endpoint', async () => {
  for (const network of [undefined, 'testnet']) {
    const wallet = await createWalletClient('http://127.0.0.1:1', {
      storage: { kind: 'memory' }, ...(network === undefined ? {} : { network }),
    });
    try {
      assert.equal(wallet.network.identity, network === 'testnet' ? 'zcash-testnet' : 'zcash-mainnet');
      assert.deepEqual(await wallet.accounts.list(), []);
      assert.equal(wallet.recovery.local, 'complete');
      await assert.rejects(wallet.propose({ accountId: 'test', to: 'test', amount: 1n }), { code: 'SYNC_REQUIRED' });
    } finally { await wallet.close(); }
  }
});

test('root import opens the shipped engine offline and persists an account without runtime configuration', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('bundled Node wallet must not fetch executable assets'); });
  const parent = new URL('../../.local/tests/', import.meta.url);
  await mkdir(parent, { recursive: true });
  const path = await mkdtemp(fileURLToPath(new URL('bundled-', parent)));
  t.after(() => rm(path, { recursive: true, force: true }));
  const fixture = JSON.parse(await readFile(new URL('../fixtures/wallet/bundle/tests/views-fixture.json', import.meta.url)));
  const network = await defineNetwork({ identity: 'bundled-test', genesisHash: '03'.repeat(32),
    parametersFormat: 'zcash-js-network/1', parameters: new TextEncoder().encode('{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}') });
  const options = { network, storage: { kind: 'node-filesystem', path },
    confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: true },
    observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, recovery: { mode: 'offline' } };
  let account, address;
  for (const reopen of [false, true]) {
    const wallet = await createWalletClient(options);
    try {
      if (!reopen) {
        account = await wallet.accounts.import({ ...fixture.import, birthday: 'fullScan' });
        await assert.rejects(wallet.accounts.restoreSigner({ accountId: account.id,
          mnemonic: new TextEncoder().encode('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about') }),
        { code: 'SIGNER_CAPABILITY_MISMATCH' });
        address = await wallet.addresses.next({ accountId: account.id, request: { format: 'transparent' } });
      } else {
        assert.deepEqual(await wallet.accounts.get({ accountId: account.id }), account);
        assert.ok((await wallet.addresses.list({ accountId: account.id })).some(item => item.address === address.address));
      }
      assert.equal((await wallet.getBalance({ accountId: account.id })).amounts, null);
    } finally { await wallet.close(); }
  }
});

test('reopened account restores mnemonic authority offline without changing wallet history', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('restoration must not fetch'); });
  const path = await mkdtemp(join(tmpdir(), 'zcash-restore-signer-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const network = await defineNetwork({ identity: 'restore-test', genesisHash: '03'.repeat(32),
    parametersFormat: 'zcash-js-network/1', parameters: new TextEncoder().encode('{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}') });
  const options = { network, storage: { kind: 'node-filesystem', path },
    confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: true },
    observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, recovery: { mode: 'offline' } };
  // Public BIP39 test vector, never funded.
  const mnemonic = new TextEncoder().encode('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  const passphrase = new TextEncoder().encode('test passphrase');
  let wallet = await createWalletClient(options), restored, binding;
  try {
    const created = await wallet.accounts.import({ mnemonic, passphrase, accountIndex: 7, birthday: 'fullScan' });
    const accountId = created.account.id;
    await created.signer.dispose();
    await wallet.close();
    wallet = await createWalletClient(options);
    const before = await wallet.accounts.list();
    const addresses = await wallet.addresses.list({ accountId });
    const scan = await wallet.getSyncStatus();
    await assert.rejects(wallet.accounts.restoreSigner({ accountId, mnemonic }), { code: 'ACCOUNT_KEY_MISMATCH' });
    restored = await wallet.accounts.restoreSigner({ accountId, mnemonic, passphrase });
    assert.deepEqual(await wallet.accounts.list(), before);
    assert.deepEqual(await wallet.addresses.list({ accountId }), addresses);
    assert.deepEqual(await wallet.getSyncStatus(), scan);
    binding = await wallet.accounts.attachSigner({ accountId, signer: restored });
    assert.equal(binding.state, 'ready');
    assert.equal((await wallet.accounts.get({ accountId })).signerAttached, true);
    assert.equal(mnemonic[0], 97);
  } finally {
    await binding?.dispose();
    await restored?.dispose();
    await wallet.close();
    mnemonic.fill(0); passphrase.fill(0);
  }
});

test('bundled native mnemonic and duplicate-account failures preserve useful diagnostics', async () => {
  const wallet = await createWalletClient('http://127.0.0.1:1', {storage:{kind:'memory'}});
  let signer;
  try {
    await assert.rejects(wallet.accounts.import({mnemonic:new TextEncoder().encode('invalid synthetic mnemonic'),accountIndex:0,birthday:'fullScan'}), error => {
      assert.equal(error.code,'INVALID_MNEMONIC'); assert.match(error.message,/mnemonic/);
      assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, /invalid synthetic mnemonic/); return true;
    });
    const mnemonic = new TextEncoder().encode('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    const input = {mnemonic,accountIndex:0,birthday:'fullScan'};
    const created = await wallet.accounts.import(input); signer = created.signer;
    await assert.rejects(wallet.accounts.import(input), error => {
      assert.equal(error.code,'ACCOUNT_COLLISION'); assert.match(error.message,/already exists/);
      assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, /abandon/); return true;
    });
    assert.equal((await wallet.accounts.list()).length,1);
  } finally {await signer?.dispose(); await wallet.close();}
});

test('create takes an explicit birthday before the first sync, and a partial address request names its cause (#356)', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('creation with a birthday must not fetch'); });
  const fixture = JSON.parse(await readFile(new URL('../fixtures/wallet/bundle/tests/views-fixture.json', import.meta.url)));
  const network = await defineNetwork({ identity: 'create-birthday-test', genesisHash: '03'.repeat(32),
    parametersFormat: 'zcash-js-network/1', parameters: new TextEncoder().encode('{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}') });
  const { firstScanHeight, priorTreeState } = fixture.import.birthday;
  const birthday = { network, firstScanHeight, priorTreeState: Uint8Array.from(Buffer.from(priorTreeState, 'hex')), source: 'checkpoint' };
  const wallet = await createWalletClient({ network, storage: { kind: 'memory' },
    confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: true },
    observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, recovery: { mode: 'offline' } });
  // Public BIP39 test vector, never funded.
  const mnemonic = new TextEncoder().encode('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  const signers = [];
  try {
    await assert.rejects(wallet.accounts.create({ mnemonic }), { code: 'SYNC_REQUIRED' });
    await assert.rejects(wallet.accounts.create({ mnemonic, birthday: 'fullScan' }), { code: 'INVALID_ARGUMENT' });
    const first = await wallet.accounts.create({ mnemonic, birthday, name: 'early' });
    signers.push(first.signer);
    assert.deepEqual([first.account.accountIndex, first.account.birthdayHeight, first.account.name], [0, firstScanHeight, 'early']);
    const second = await wallet.accounts.create({ mnemonic, birthday });
    signers.push(second.signer);
    assert.equal(second.account.accountIndex, 1, 'create still picks the next index');
    const accountId = first.account.id;
    const before = await wallet.addresses.list({ accountId });
    for (const request of [{ format: 'unified', sapling: 'require' }, { format: 'unified', transparent: 'omit', ironwood: 'require' }]) {
      await assert.rejects(wallet.addresses.next({ accountId, request }),
        { code: 'INVALID_ARGUMENT', detail: 'ADDRESS_REQUEST_INCOMPLETE', recovery: 'correct-input' });
    }
    assert.deepEqual(await wallet.addresses.list({ accountId }), before, 'a refused request exposes no address');
    assert.deepEqual((await wallet.addresses.next({ accountId })).receiverTypes, ['p2pkh', 'sapling', 'orchard']);
    const sapling = await wallet.addresses.next({ accountId,
      request: { format: 'unified', transparent: 'omit', sapling: 'require', ironwood: 'omit' } });
    assert.deepEqual(sapling.receiverTypes, ['sapling'], 'a Sapling receiver is available under the defaults');
    assert.equal(mnemonic[0], 97);
  } finally {
    for (const signer of signers) await signer.dispose();
    await wallet.close();
    mnemonic.fill(0);
  }
});
