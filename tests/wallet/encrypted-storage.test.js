import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWalletClient, defineNetwork } from '@zcashlabs/zcash.js';
import { encryptStorage, checkUnencryptedStorage, nodePrimitives } from '../../dist/src/runtime/encrypted-storage.js';
import { memoryHost } from '../support/memory-storage-host.js';

const primitives = nodePrimitives(crypto);

// In-memory stand-in for the Linux filesystem host. Each handle addresses one named file.

const key = () => crypto.randomBytes(32);
const random = n => new Uint8Array(crypto.randomBytes(n));

function check(wrapped, handle, model) {
  assert.equal(wrapped.size(handle), model.length);
  const out = new Uint8Array(model.length + 100);
  const count = wrapped.read(handle, out, 0);
  assert.equal(count, model.length);
  assert.deepEqual(out.subarray(0, count), model);
}

function write(model, source, at) {
  const end = Math.max(model.length, at + source.length);
  const next = new Uint8Array(end);
  next.set(model);
  next.set(source, at);
  return next;
}

for (const path of ['wallet.db', 'wallet.db-journal']) {
  test(`${path}: random writes, truncation and reopen match a plaintext model`, () => {
    const master = key(), host = memoryHost();
    let wrapped = encryptStorage(host, primitives, master);
    let handle = wrapped.open(path, true, false);
    let model = new Uint8Array(0);
    const rng = (n) => crypto.randomInt(n);
    for (let step = 0; step < 300; step++) {
      const choice = rng(10);
      if (choice < 7) {
        const at = rng(Math.max(1, model.length + 9000));
        const data = random(1 + rng(9000));
        wrapped.write(handle, data, at);
        model = write(model, data, at);
      } else if (choice < 9) {
        const size = rng(model.length + 1);
        wrapped.truncate(handle, size);
        model = model.slice(0, size);
      } else {
        wrapped.close(handle);
        wrapped.release();
        host.owned = true;
        wrapped = encryptStorage(host, primitives, master);
        handle = wrapped.open(path, false, false);
      }
      check(wrapped, handle, model);
    }
    wrapped.close(handle);
  });
}

test('ciphertext never contains written plaintext and the SQLite header is hidden', () => {
  const host = memoryHost(), wrapped = encryptStorage(host, primitives, key());
  const marker = new TextEncoder().encode('SQLite format 3\0-marker-0123456789');
  const page = new Uint8Array(4096);
  page.set(marker, 0);
  for (const path of ['wallet.db', 'wallet.db-journal']) {
    const handle = wrapped.open(path, true, false);
    wrapped.write(handle, page, 0);
    wrapped.write(handle, page, 4096);
    wrapped.close(handle);
    assert.equal(Buffer.from(host.files.get(path)).indexOf(Buffer.from(marker.subarray(0, 16))), -1);
  }
});

test('admission rejects a wrong key, a plaintext database and encrypted files without a key', () => {
  const host = memoryHost(), master = key();
  const wrapped = encryptStorage(host, primitives, master);
  const handle = wrapped.open('wallet.db', true, false);
  wrapped.write(handle, random(4096), 0);
  wrapped.close(handle);
  assert.throws(() => encryptStorage(host, primitives, key()), { message: 'STORAGE_KEY_MISMATCH' });
  assert.throws(() => checkUnencryptedStorage(host), { message: 'STORAGE_KEY_MISMATCH' });
  assert.equal(encryptStorage(host, primitives, master).owned, true);

  const plain = memoryHost(new Map([['wallet.db', new TextEncoder().encode('SQLite format 3\0' + 'x'.repeat(100))]]));
  assert.throws(() => encryptStorage(plain, primitives, master), { message: 'STORAGE_KEY_MISMATCH' });
  assert.equal(checkUnencryptedStorage(plain), plain);
  assert.throws(() => encryptStorage(memoryHost(), primitives, new Uint8Array(31)), { message: 'INVALID_ARGUMENT' });
});

test('a torn journal append keeps every earlier frame and later appends follow the valid tail', () => {
  const host = memoryHost(), master = key();
  let wrapped = encryptStorage(host, primitives, master);
  let handle = wrapped.open('wallet.db-journal', true, false);
  const first = random(5000), second = random(3000);
  wrapped.write(handle, first, 0);
  const durable = host.files.get('wallet.db-journal').length;
  wrapped.write(handle, second, first.length);
  wrapped.close(handle);
  // Simulate a crash during the second append.
  host.files.set('wallet.db-journal', host.files.get('wallet.db-journal').slice(0, durable + 1000));
  wrapped = encryptStorage(host, primitives, master);
  handle = wrapped.open('wallet.db-journal', false, false);
  check(wrapped, handle, first);
  assert.equal(host.files.get('wallet.db-journal').length, durable, 'unauthenticated tail removed');
  const third = random(10);
  wrapped.write(handle, third, first.length);
  check(wrapped, handle, write(first, third, first.length));
  wrapped.close(handle);
});

test('database blocks are authenticated; a torn tail without ciphertext is ignored', () => {
  const host = memoryHost(), master = key();
  let wrapped = encryptStorage(host, primitives, master);
  let handle = wrapped.open('wallet.db', true, false);
  const data = random(8192);
  wrapped.write(handle, data, 0);
  wrapped.close(handle);
  const stored = host.files.get('wallet.db');
  host.files.set('wallet.db', Uint8Array.from([...stored, ...random(20)]));
  wrapped = encryptStorage(host, primitives, master);
  handle = wrapped.open('wallet.db', false, false);
  check(wrapped, handle, data);
  wrapped.close(handle);

  const tampered = Uint8Array.from(stored);
  tampered[64 + 4124 + 100] ^= 1;
  host.files.set('wallet.db', tampered);
  wrapped = encryptStorage(host, primitives, master);
  handle = wrapped.open('wallet.db', false, false);
  const out = new Uint8Array(4096);
  assert.equal(wrapped.read(handle, out, 0), 4096);
  assert.throws(() => wrapped.read(handle, out, 4096), error => error.code === 'EIO');
  wrapped.close(handle);
});

test('encrypted Linux wallet reopens with its key and rejects missing or wrong keys', async t => {
  if (process.platform !== 'linux') return t.skip('persistent wallet storage requires Linux');
  const root = await mkdtemp(join(tmpdir(), 'zcash-encrypted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'wallet');
  const fixture = JSON.parse(await readFile(new URL('../fixtures/wallet/bundle/tests/views-fixture.json', import.meta.url)));
  const network = await defineNetwork({ identity: 'encrypted-test', genesisHash: '03'.repeat(32),
    parametersFormat: 'zcash-js-network/1', parameters: new TextEncoder().encode('{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}') });
  const master = key();
  const open = encryptionKey => createWalletClient('https://offline.invalid', { network,
    storage: { kind: 'node-filesystem', path, ...(encryptionKey ? { encryptionKey } : {}) } });
  const callerKey = Uint8Array.from(master);
  const wallet = await open(callerKey);
  callerKey.fill(0); // the SDK keeps its own copy
  let account;
  try {
    account = await wallet.accounts.import({ ...fixture.import, birthday: 'fullScan' });
    // A second owner of the same directory waits for the first: retry, nothing to fix (#431).
    await assert.rejects(open(Uint8Array.from(master)),
      { code: 'STORAGE_BUSY', retryable: true, recovery: 'none', stage: 'storage' });
  } finally { await wallet.close(); }

  for (const name of await readdir(path)) {
    const bytes = await readFile(join(path, name));
    assert.equal(bytes.indexOf(Buffer.from('SQLite format 3')), -1, `${name} is encrypted`);
  }
  const reopened = await open(Uint8Array.from(master));
  try {
    assert.deepEqual(await reopened.accounts.get({ accountId: account.id }), account);
  } finally { await reopened.close(); }
  await assert.rejects(open(key()), { code: 'STORAGE_KEY_MISMATCH' });
  await assert.rejects(open(undefined), { code: 'STORAGE_KEY_MISMATCH' });
  await assert.rejects(createWalletClient('https://offline.invalid', { network,
    storage: { kind: 'node-filesystem', path, encryptionKey: new Uint8Array(16) } }), { code: 'INVALID_ARGUMENT' });
});

test('an unsynced journal header is treated as empty, not as a wrong key (#120)', () => {
  const master = key();
  // A damaged (non-zero) header fails closed and is kept: truncating could drop a rollback.
  {
    const host = memoryHost();
    const wrapped = encryptStorage(host, primitives, master);
    const handle = wrapped.open('wallet.db', true, false);
    wrapped.write(handle, random(4096), 0);
    wrapped.close(handle);
    const garbage = random(200);
    garbage[0] = 0;
    host.files.set('wallet.db-journal', garbage);
    assert.throws(() => encryptStorage(host, primitives, master), error => error.code === 'EIO');
    assert.deepEqual(host.files.get('wallet.db-journal'), garbage, 'damage is kept');
  }
  for (const junk of [new Uint8Array(4096), new Uint8Array(64)]) {
    const host = memoryHost();
    const wrapped = encryptStorage(host, primitives, master);
    const handle = wrapped.open('wallet.db', true, false);
    const data = random(8192);
    wrapped.write(handle, data, 0);
    wrapped.close(handle);
    host.files.set('wallet.db-journal', junk);
    const reopened = encryptStorage(host, primitives, master);
    const journal = reopened.open('wallet.db-journal', false, false);
    assert.equal(reopened.size(journal), 0);
    reopened.close(journal);
    assert.equal(host.files.get('wallet.db-journal').length, 0, 'the unsynced header is discarded');
    const again = reopened.open('wallet.db', false, false);
    check(reopened, again, data);
    reopened.close(again);
  }
  // A valid magic with a failing check is still a wrong key.
  const host = memoryHost();
  const wrapped = encryptStorage(host, primitives, master);
  const handle = wrapped.open('wallet.db-journal', true, false);
  wrapped.write(handle, random(100), 0);
  wrapped.close(handle);
  assert.throws(() => encryptStorage(host, primitives, key()), { message: 'STORAGE_KEY_MISMATCH' });
});

test('the master key copy is zeroed on release and on refused admission (#113)', async () => {
  const seen = [];
  const spy = { ...primitives, hmacSha256: (k, d) => { seen.push(k); return primitives.hmacSha256(k, d); } };
  const host = memoryHost(), master = key();
  const wrapped = encryptStorage(host, spy, master);
  const handle = wrapped.open('wallet.db', true, false);
  wrapped.write(handle, random(4096), 0);
  wrapped.close(handle);
  wrapped.release();
  assert.ok(seen.length > 0);
  assert.ok(seen.every(copy => copy.every(b => b === 0)), 'released master copy is zeroed');
  assert.ok(master.some(b => b !== 0), "the caller's own key is untouched");
  seen.length = 0;
  host.owned = true;
  assert.throws(() => encryptStorage(host, spy, key()), { message: 'STORAGE_KEY_MISMATCH' });
  assert.ok(seen.length > 0 && seen.every(copy => copy.every(b => b === 0)), 'refused master copy is zeroed');
});

test('normalizing storage keeps one key copy, cleared only by the SDK (#113)', async () => {
  const { walletStorage, clearStorageKey } = await import('../../dist/src/runtime/wallet.js');
  const caller = key();
  const storage = walletStorage({ kind: 'node-filesystem', path: '/tmp/x', encryptionKey: caller }, false);
  assert.notEqual(storage.encryptionKey, caller);
  assert.equal(walletStorage(storage, false), storage, 'already normalized: no second copy');
  clearStorageKey({ kind: 'node-filesystem', path: '/tmp/x', encryptionKey: caller });
  assert.ok(caller.some(b => b !== 0), 'a caller record is never cleared');
  clearStorageKey(storage);
  assert.ok(storage.encryptionKey.every(b => b === 0));
});

// #455 P1: an encrypted wallet stored under the previous built-in testnet preset
// (zcash-js-network/2) reopens with the same key under the current preset, keeps its
// checkpoint-birthday account and onboards another, persistently.
test('encrypted /2 testnet preset wallet upgrades to /3 and keeps onboarding', async t => {
  if (process.platform !== 'linux') return t.skip('persistent wallet storage requires Linux');
  t.mock.method(globalThis, 'fetch', () => { throw Error('offline'); });
  const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'zcash-encrypted-rebind-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'wallet');
  const v2 = { encoding: 'test', Overwinter: 207500, Sapling: 280000, Blossom: 584000, Heartwood: 903800,
    Canopy: 1028500, Nu5: 1842420, Nu6: 2976000, Nu6_1: 3536500, Nu6_2: 4052000, Nu6_3: 4134000, Nu7: 4465026 };
  const previous = await defineNetwork({ identity: 'zcash-testnet',
    genesisHash: '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38',
    parametersFormat: 'zcash-js-network/2', parameters: new TextEncoder().encode(JSON.stringify(v2)) });
  // A TreeState (protobuf) at height first - 1 with empty trees.
  const tree = first => {
    const text = s => [...new TextEncoder().encode(s)];
    const varint = n => { const out = []; while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); } out.push(n); return out; };
    const field = (tag, s) => [tag, s.length, ...text(s)];
    return Uint8Array.from([...field(0x0a, 'test'), 0x10, ...varint(first - 1), ...field(0x1a, '07'.repeat(32)),
      0x20, 1, ...field(0x2a, '000000'), ...field(0x32, '000000'), ...field(0x3a, '000000')]);
  };
  const master = key();
  const open = network => createWalletClient('https://offline.invalid', { network, recovery: { mode: 'offline' },
    storage: { kind: 'node-filesystem', path, encryptionKey: Uint8Array.from(master) } });
  const mnemonic = () => new TextEncoder().encode('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  const signers = [];
  let original;
  const before = await open(previous);
  try {
    const created = await before.accounts.create({ mnemonic: mnemonic(),
      birthday: { network: previous, firstScanHeight: 4_200_000, priorTreeState: tree(4_200_000), source: 'checkpoint' } });
    signers.push(created.signer);
    original = created.account;
  } finally {
    for (const signer of signers.splice(0)) await signer.dispose();
    await before.close();
  }
  for (const name of await readdir(path)) {
    const bytes = await readFile(join(path, name));
    assert.equal(bytes.indexOf(Buffer.from('SQLite format 3')), -1, `${name} is encrypted`);
  }
  const upgraded = await open('testnet');
  let added;
  try {
    assert.equal(upgraded.network.identity, 'zcash-testnet');
    assert.deepEqual((await upgraded.accounts.list()).map(a => a.id), [original.id]);
    assert.equal((await upgraded.accounts.get({ accountId: original.id })).birthdayHeight, 4_200_000);
    const second = await upgraded.accounts.create({ mnemonic: mnemonic(),
      birthday: { network: upgraded.network, firstScanHeight: 4_200_001, priorTreeState: tree(4_200_001), source: 'checkpoint' } });
    signers.push(second.signer);
    added = second.account;
    assert.equal(added.accountIndex, 1);
  } finally {
    for (const signer of signers.splice(0)) await signer.dispose();
    await upgraded.close();
  }
  const reopened = await open('testnet');
  try {
    assert.deepEqual((await reopened.accounts.list()).map(a => a.id).sort(), [original.id, added.id].sort());
  } finally { await reopened.close(); }
  await assert.rejects(open('testnet').then(w => w.close()).then(() => createWalletClient('https://offline.invalid',
    { network: 'testnet', storage: { kind: 'node-filesystem', path, encryptionKey: key() } })), { code: 'STORAGE_KEY_MISMATCH' });
});
