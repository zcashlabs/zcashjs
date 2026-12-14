// Node createEngine: coded input errors, the module's declared memory limits, and no
// engine threads left behind by a failed start (#153, #199).
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { createEngine } from '../../packages/voting/engine/node.js';
import { isVotingError } from '../../packages/voting/index.js';
import { engineConsumer } from './bundle-engine.js';

// A minimal module importing shared memory of 1..2 pages: not an engine, so it fails
// in startup after it is instantiated. With `spawns`, its _initialize starts one thread;
// with `abi`, it has just enough of the engine ABI to start.
const name = text => [text.length, ...new TextEncoder().encode(text)];
const section = (id, bytes) => [id, bytes.length, ...bytes];
function module({ spawns = false, abi = false } = {}) {
  const memory = [...name('env'), ...name('memory'), 2, 3, 1, 2];
  if (abi) {
    return Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
      ...section(1, [3, 0x60, 0, 0, 0x60, 0, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
      ...section(2, [1, ...memory]),
      ...section(3, [3, 0, 1, 2]),
      ...section(7, [3, ...name('_initialize'), 0, 0, ...name('zb_abi_version'), 0, 1, ...name('__wbindgen_malloc'), 0, 2]),
      ...section(10, [3, 2, 0, 0x0b, 4, 0, 0x41, 1, 0x0b, 4, 0, 0x41, 0, 0x0b]));
  }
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
    { wasm: null, root }, { wasm: 42, root }, { wasm, root, maximumPages: 0 }, { wasm, root, maximumPages: 1.5 },
    { wasm: new URL('https://app.test/engine.wasm'), root }, { wasm: 'https://app.test/engine.wasm', root }]) {
    await assert.rejects(createEngine(options), { code: 'INVALID_ARGUMENT', message: /^createEngine: / }, JSON.stringify(options));
  }
  // maximumPages is checked before the module is compiled (#199).
  await assert.rejects(createEngine({ wasm: Uint8Array.of(1, 2, 3), root, maximumPages: 65537 }),
    { code: 'INVALID_ARGUMENT', message: /^createEngine: `maximumPages`/ });
  // Bytes that are not WebAssembly, and a path that does not exist: VotingErrors with no path in the message (#332).
  const missing = join(root, 'missing.wasm');
  await assert.rejects(createEngine({ wasm: Uint8Array.of(1, 2, 3), root }), error => isVotingError(error)
    && error.code === 'RUNTIME_UNAVAILABLE' && error.cause instanceof WebAssembly.CompileError);
  await assert.rejects(createEngine({ wasm: missing, root }), error => isVotingError(error)
    && error.code === 'ASSET_UNAVAILABLE' && !error.message.includes(root) && error.cause.path === missing);
  await assert.rejects(createEngine({ wasm, root: join(root, 'secret-dir') }), error => isVotingError(error)
    && error.code === 'INVALID_ARGUMENT' && !error.message.includes('secret-dir'));
});

test('wasm defaults to the engine.wasm of the installed @zcashlabs/zcash.js-voting-engine (#144, #391)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'voting-engine-'));
  const consumer = engineConsumer();
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(consumer, { recursive: true, force: true }); });
  // Installed beside the voting package, the engine package's engine.wasm is the default:
  // here a stand-in, which compiles and is then refused as no engine.
  const installed = join(consumer, 'node_modules/@zcashlabs/zcash.js-voting');
  const { createEngine: installedEngine } = await import(pathToFileURL(join(installed, 'engine/node.js')).href);
  // The path the installed package reads: its import.meta.url, through symlinks (macOS's
  // temporary directory is under /var, a link to /private/var) (#453).
  const engineWasm = join(realpathSync(consumer), 'node_modules/@zcashlabs/zcash.js-voting-engine/engine.wasm');
  writeFileSync(engineWasm, module());
  await assert.rejects(installedEngine({ root }), { code: 'RUNTIME_UNAVAILABLE', message: /not a WASI reactor/ });
  rmSync(engineWasm);
  // The installed copy has its own VotingError registry, so its errors are checked by shape.
  await assert.rejects(installedEngine({ root }), error => error.name === 'VotingError' && error.code === 'ASSET_UNAVAILABLE'
    && !error.message.includes(consumer) && error.cause.path === engineWasm);
  // Without the engine package (a broken install; this checkout links none), no `wasm` is
  // ASSET_UNAVAILABLE naming the package; a given `wasm` never needs it.
  // The loader's error is the cause; the message is fixed text (#332).
  await assert.rejects(createEngine({ root }), error => isVotingError(error) && error.code === 'ASSET_UNAVAILABLE'
    && /^createEngine: the engine module is missing: @zcashlabs\/zcash\.js-voting-engine, a dependency of @zcashlabs\/zcash\.js-voting, did not load, so the install is broken; reinstall @zcashlabs\/zcash\.js-voting, or pass `wasm`\.$/.test(error.message)
    && error.cause instanceof Error);
  // An install without the engine package (a fresh one: module resolution is cached).
  const bare = engineConsumer();
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  rmSync(join(bare, 'node_modules/@zcashlabs/zcash.js-voting-engine'), { recursive: true });
  const { createEngine: bareEngine } = await import(pathToFileURL(join(bare, 'node_modules/@zcashlabs/zcash.js-voting/engine/node.js')).href);
  await assert.rejects(bareEngine({ root }), { code: 'ASSET_UNAVAILABLE', message: /zcash\.js-voting-engine/ });
  await assert.rejects(bareEngine({ wasm: module().buffer, root }), { code: 'RUNTIME_UNAVAILABLE', message: /not a WASI reactor/ });
});

test('createEngine takes ArrayBuffer bytes and keeps memory within the declared maximum (#153)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'voting-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Instantiated (no LinkError over a maximum above the declared 2 pages), then refused as no engine.
  await assert.rejects(createEngine({ wasm: module().buffer, root }), { code: 'RUNTIME_UNAVAILABLE', message: /not a WASI reactor/ });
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

test('a closed engine refuses calls with CLOSED, start() as a rejection (#150, #199)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'voting-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engine = await createEngine({ wasm: module({ abi: true }), root });
  await engine.close();
  assert.throws(() => engine.createRuntime(), { code: 'CLOSED' });
  assert.throws(() => engine.call(0, 'version', new Uint8Array()), { code: 'CLOSED' });
  const started = engine.start(0, 'version', new Uint8Array());
  await assert.rejects(started, { code: 'CLOSED' });
});
