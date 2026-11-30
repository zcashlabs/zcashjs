// The Node WASI host behind the voting engine: engine fds reach only files the engine
// opened itself (#100).
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createShared, wasiImports } from '../../packages/voting/engine/wasi.js';

const EBADF = 8, FD_OFFSET = 1024, PREOPEN = 3;

test('engine fds reach only files the engine opened (#100)', () => {
  const root = mkdtempSync(join(tmpdir(), 'wasi-host-'));
  const outside = join(mkdtempSync(join(tmpdir(), 'wasi-app-')), 'app.log');
  writeFileSync(outside, 'app data');
  const app = openSync(outside, 'r+');
  try {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const wasi = wasiImports(memory, root, createShared());
    const view = new DataView(memory.buffer), bytes = new Uint8Array(memory.buffer);
    // iovec at 0: buffer at 64, 4 bytes "evil"; result count at 32.
    bytes.set(new TextEncoder().encode('evil'), 64);
    view.setUint32(0, 64, true); view.setUint32(4, 4, true);
    assert.equal(wasi.fd_write(app + FD_OFFSET, 0, 1, 32), EBADF, 'app fd is not writable through the engine');
    assert.equal(wasi.fd_read(app + FD_OFFSET, 0, 1, 32), EBADF, 'app fd is not readable through the engine');
    assert.equal(wasi.fd_close(app + FD_OFFSET), EBADF, 'app fd cannot be closed by the engine');
    assert.equal(readFileSync(outside, 'utf8'), 'app data');

    // A file the engine opens itself works, and closing it twice is EBADF.
    bytes.set(new TextEncoder().encode('own.db'), 128);
    assert.equal(wasi.path_open(PREOPEN, 0, 128, 6, 1, 0n, 0n, 0, 40), 0);
    const fd = view.getUint32(40, true);
    assert.equal(wasi.fd_write(fd, 0, 1, 32), 0);
    assert.equal(wasi.fd_close(fd), 0);
    assert.equal(wasi.fd_close(fd), EBADF);
  } finally {
    closeSync(app);
    rmSync(root, { recursive: true, force: true });
  }
});
