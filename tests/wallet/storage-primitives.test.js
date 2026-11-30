// Browser wallets encrypt OPFS storage with the wallet WASM's primitives (#33). They must
// produce exactly what node:crypto produces, so one format serves browsers, Node and
// native storage, and files move between them.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { encryptStorage, nodePrimitives } from '../../dist/src/runtime/encrypted-storage.js';
import { memoryHost } from '../support/memory-storage-host.js';

const assets = new URL('../../dist/src/runtime/assets/wallet/', import.meta.url);
const wallet = await import(new URL('wallet.mjs', assets));
wallet.initializeWalletRuntime(new Uint8Array(await readFile(new URL('bindings_bg.wasm', assets))));
const wasm = wallet.storagePrimitives();
const node = nodePrimitives(crypto);
const bytes = (length, seed) => Uint8Array.from({ length }, (_, i) => (i * 31 + seed) & 0xff);

test('the packaged wallet module exports synchronous storage primitives (#33)', () => {
  for (const name of ['random', 'hmacSha256', 'hkdfSha256', 'aesGcmSeal', 'aesGcmOpen']) {
    assert.equal(typeof wasm[name], 'function', name);
  }
  const out = new Uint8Array(32);
  wasm.random(out);
  assert.ok(out.some(b => b !== 0));
});

test('WASM and node:crypto primitives produce identical bytes (#33)', () => {
  const key = bytes(32, 1), nonce = bytes(12, 2), aad = bytes(9, 3), salt = bytes(32, 4), info = bytes(20, 5);
  assert.deepEqual(wasm.hmacSha256(key, bytes(100, 6)), node.hmacSha256(key, bytes(100, 6)));
  assert.deepEqual(wasm.hkdfSha256(key, salt, info, 32), node.hkdfSha256(key, salt, info, 32));
  for (const length of [0, 1, 4096, 4097]) {
    const plain = bytes(length, 7);
    const sealed = wasm.aesGcmSeal(key, nonce, plain, aad);
    assert.deepEqual(sealed, node.aesGcmSeal(key, nonce, plain, aad), `seal ${length}`);
    assert.deepEqual(node.aesGcmOpen(key, nonce, sealed, aad), plain);
    assert.deepEqual(wasm.aesGcmOpen(key, nonce, sealed, aad), plain);
    const tampered = sealed.slice(); tampered[0] ^= 1;
    assert.equal(wasm.aesGcmOpen(key, nonce, tampered, aad), undefined);
    assert.equal(wasm.aesGcmOpen(key, nonce, sealed, bytes(9, 8)), undefined, 'wrong AAD');
  }
});

test('a file encrypted with the WASM primitives reads back through node:crypto (#33)', async () => {
  const master = bytes(32, 9), files = new Map();
  const written = encryptStorage(memoryHost(files), wasm, master);
  const handle = written.open('wallet.db', true, false);
  const page = bytes(4096 * 3 + 100, 10);
  written.write(handle, page, 0);
  written.close(handle);
  assert.deepEqual(files.get('wallet.db').subarray(0, 8), new TextEncoder().encode('ZJSWENC1'));
  const read = encryptStorage(memoryHost(files), node, master);
  const again = read.open('wallet.db', false, true), out = new Uint8Array(page.length);
  assert.equal(read.read(again, out, 0), page.length);
  assert.deepEqual(out, page);
});
