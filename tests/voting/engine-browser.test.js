// The browser createEngine's startup, over stand-in workers: coded errors, threads the
// reactor starts while initializing, and a bundle whose engine workers never load (#199, #200).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from '../../packages/voting/engine/browser.js';

// A module importing shared memory of 1..2 pages: enough to compile; the stand-in host never runs it.
const name = text => [text.length, ...new TextEncoder().encode(text)];
const imports = [1, ...name('env'), ...name('memory'), 2, 3, 1, 2];
const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 2, imports.length, ...imports);

/**
 * Installs a stand-in `Worker` for one test. `behave(worker, message)` answers each message a
 * worker is sent, by file name; the default answers `init` with ready. Returns the workers made.
 */
function workers(t, behave = {}) {
  const made = [];
  globalThis.crossOriginIsolated = true;
  globalThis.Worker = class {
    constructor(url) {
      this.file = String(url).split('/').at(-1);
      this.terminated = false;
      made.push(this);
    }
    send(data) { setTimeout(() => this.onmessage?.({ data })); }
    fail(event) { setTimeout(() => this.onerror?.(event)); }
    postMessage(message) {
      const answer = behave[this.file] ?? ((worker, { type }) => { if (type === 'init') worker.send({ type: 'ready' }); });
      answer(this, message);
    }
    terminate() { this.terminated = true; }
  };
  t.after(() => { delete globalThis.Worker; delete globalThis.crossOriginIsolated; });
  return made;
}

test('the browser engine refuses unusable options and environments with codes (#199)', async t => {
  workers(t);
  for (const options of [{ wasm, maximumPages: 0 }, { wasm: Uint8Array.of(1, 2, 3), maximumPages: 1.5 }, { wasm, initialPages: -1 }]) {
    await assert.rejects(createEngine(options), { code: 'INVALID_ARGUMENT', message: /^createEngine: / }, JSON.stringify(options));
  }
  await assert.rejects(createEngine({ wasm: new Response('missing', { status: 404 }) }), { code: 'ASSET_UNAVAILABLE', message: /404/ });
  const { fetch } = globalThis;
  globalThis.fetch = async () => new Response('missing', { status: 404, statusText: 'Not Found' });
  t.after(() => { globalThis.fetch = fetch; });
  await assert.rejects(createEngine({ wasm: 'https://app.test/engine.wasm' }),
    { code: 'ASSET_UNAVAILABLE', message: /https:\/\/app\.test\/engine\.wasm.*404 Not Found/ });
  globalThis.crossOriginIsolated = false;
  await assert.rejects(createEngine({ wasm }), { code: 'RUNTIME_UNAVAILABLE', message: /cross-origin isolation/ });
});

test('threads the engine starts while initializing are started (#199)', { timeout: 10000 }, async t => {
  const made = workers(t, {
    // _initialize starts a thread and waits on it: ready only once that thread is running.
    'browser-host.js': (host, { type }) => { if (type === 'init') host.send({ type: 'spawn', tid: 1, arg: 0 }); },
    'browser-thread.js': (thread, { tid }) => made.find(w => w.file === 'browser-host.js').send({ type: 'ready', tid }),
  });
  const engine = await createEngine({ wasm });
  assert.deepEqual(made.map(w => w.file), ['browser-fs.js', 'browser-host.js', 'browser-thread.js']);
  await engine.close();
  // start() on a closed engine rejects rather than throws.
  const started = engine.start(0, 'version', new Uint8Array());
  await assert.rejects(started, { code: 'CLOSED' });
});

test('a thread that crashes while the engine initializes fails startup (#199)', { timeout: 10000 }, async t => {
  const made = workers(t, {
    'browser-host.js': (host, { type }) => { if (type === 'init') host.send({ type: 'spawn', tid: 1, arg: 0 }); },
    'browser-thread.js': thread => thread.fail({ message: 'RuntimeError: unreachable' }),
  });
  await assert.rejects(createEngine({ wasm }), { code: 'WORKER_CRASHED', message: /unreachable/ });
  assert.ok(made.every(w => w.terminated));
});

test('engine workers that never load fail with a coded bundling hint (#200)', async t => {
  // A bundle that kept `new URL('./browser-fs.js', import.meta.url)` but emitted no such file.
  const made = workers(t, { 'browser-fs.js': worker => worker.fail({ type: 'error' }) });
  await assert.rejects(createEngine({ wasm }),
    { code: 'RUNTIME_UNAVAILABLE', message: /file system: its script did not load\. .*worker plugin/ });
  assert.ok(made.every(w => w.terminated));
});
