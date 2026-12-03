// Node createEngine: coded input errors, the module's declared memory limits, and no
// engine threads left behind by a failed start (#153).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { createEngine } from '../../packages/voting/engine/node.js';

// A minimal module importing shared memory of 1..2 pages: not an engine, so it fails
// in startup after it is instantiated. With `spawns`, its _initialize starts one thread.
const name = text => [text.length, ...new TextEncoder().encode(text)];
const section = (id, bytes) => [id, bytes.length, ...bytes];
function module({ spawns = false } = {}) {
  const memory = [...name('env'), ...name('memory'), 2, 3, 1, 2];
  if (!spawns) return Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, ...section(2, [1, ...memory]));
  return Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [3, 0x60, 0, 0, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 0]),
    ...section(2, [2, ...memory, ...name('wasi'), ...name('thread-spawn'), 0, 1]),
    ...section(3, [2, 0, 2]),
    ...section(7, [2, ...name('_initialize'), 0, 1, ...name('wasi_thread_start'), 0, 2]),
    ...section(10, [2, 7, 0, 0x41, 0, 0x10, 0, 0x1a, 0x0b, 2, 0, 0x0b]));
}

test('createEngine refuses bad options with INVALID_ARGUMENT (#153)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'voting-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'file');
  writeFileSync(file, '');
  const wasm = module();
  for (const options of [undefined, null, { wasm }, { wasm, root: '' }, { wasm, root: file }, { wasm, root: join(root, 'missing') },
    { root }, { wasm: 42, root }, { wasm, root, maximumPages: 0 }, { wasm, root, maximumPages: 1.5 }]) {
    await assert.rejects(createEngine(options), { code: 'INVALID_ARGUMENT' }, JSON.stringify(options));
  }
});

test('createEngine takes ArrayBuffer bytes and keeps memory within the declared maximum (#153)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'voting-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Instantiated (no LinkError over a maximum above the declared 2 pages), then refused as no engine.
  await assert.rejects(createEngine({ wasm: module().buffer, root }), /not a WASI reactor/);
});

test('a failed start terminates the engine threads it started (#153)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'voting-engine-'));
  const { terminate } = Worker.prototype;
  let terminated = 0;
  Worker.prototype.terminate = function () { terminated++; return terminate.call(this); };
  t.after(() => { Worker.prototype.terminate = terminate; rmSync(root, { recursive: true, force: true }); });
  // _initialize spawns a thread, then the missing ABI fails startup.
  await assert.rejects(createEngine({ wasm: module({ spawns: true }), root }));
  assert.equal(terminated, 1);
});
