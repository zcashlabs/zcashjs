// The storage host's reads and writes must survive WASM memory growth during the backend
// call: encrypted storage calls back into the wallet WASM (its AES-GCM primitives), which
// can grow and so detach any view of memory taken before the call (browser OPFS, #33).
import assert from 'node:assert/strict';
import test from 'node:test';
import { attach, file_open, file_read, file_write, RC } from '../../bindings/wallet-host/storage-host.mjs';

test('file reads and writes survive WASM memory growth inside the backend call', () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 64 });
  const stored = new Uint8Array(4096).map((_, i) => i * 7);
  let written, failRead = false;
  const handle = {};
  attach(memory, {
    owned: true,
    open: () => handle,
    close() {},
    read(h, target, at) {
      memory.grow(1); // detaches every earlier view of memory.buffer
      if (failRead) throw Object.assign(Error('damaged block'), { code: 'EIO' });
      target.set(stored.subarray(at, at + target.length));
      return Math.min(target.length, stored.length - at);
    },
    write(h, source, at) {
      memory.grow(1);
      written = { bytes: Uint8Array.from(source), at };
      return source.length;
    },
    truncate() {}, sync() {}, size: () => stored.length, delete() {}, access: () => true, release() {},
  });
  const view = () => new Uint8Array(memory.buffer);
  view().set(new TextEncoder().encode('/wallet.db\0'), 0);
  const OUT = 64, BUF = 1024;
  assert.equal(file_open(0, 0x100 | 2 | 4, OUT), RC.OK);
  const id = new DataView(memory.buffer).getInt32(OUT, true);

  assert.equal(file_read(id, BUF, 512, 1000n), RC.OK);
  assert.deepEqual(view().subarray(BUF, BUF + 512), stored.subarray(1000, 1512));
  // A short read zero-fills the rest of the caller's buffer.
  view().fill(0xff, BUF, BUF + 512);
  assert.equal(file_read(id, BUF, 512, 3840n), RC.SHORT);
  assert.deepEqual(view().subarray(BUF, BUF + 256), stored.subarray(3840));
  assert.ok(view().subarray(BUF + 256, BUF + 512).every(b => b === 0));

  // A failing read leaves the caller's buffer zeroed, not holding earlier contents.
  view().fill(0xff, BUF, BUF + 512);
  failRead = true;
  assert.equal(file_read(id, BUF, 512, 0n), RC.READ);
  assert.ok(view().subarray(BUF, BUF + 512).every(b => b === 0));
  failRead = false;

  const source = new Uint8Array(300).map((_, i) => 255 - i);
  view().set(source, BUF);
  assert.equal(file_write(id, BUF, 300, 77n), RC.OK);
  assert.deepEqual(written, { bytes: source, at: 77 });
});
