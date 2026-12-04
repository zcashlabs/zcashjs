// The browser voting engine bundles: every engine worker is emitted as its own chunk and
// nothing is left for the browser to resolve by package name (#145).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { bundleEngine, engineConsumer } from './bundle-engine.js';

const WORKERS = {
  'browser-fs.js': /createSyncAccessHandle/,
  'browser-host.js': /type === ["']wallet["']/,
  'browser-thread.js': /wasi_thread_start\(/,
};

for (const bundler of ['rolldown', 'webpack']) {
  test(`${bundler} emits every voting engine worker (#145)`, async t => {
    assert.ok(existsSync(resolve(import.meta.dirname, '../../dist/src/engine-host.js')), 'run npm run build first');
    const { out, files } = await bundleEngine(bundler);
    t.after(() => rmSync(out, { recursive: true, force: true }));
    const entry = files.get('entry.js');
    assert.ok(entry, [...files.keys()].join());
    for (const [worker, marker] of Object.entries(WORKERS)) {
      const chunks = [...files].filter(([name, code]) => name !== 'entry.js' && marker.test(code));
      assert.equal(chunks.length, 1, `${worker} is emitted as one chunk: ${[...files.keys()].join()}`);
      assert.doesNotMatch(entry, new RegExp(`["']\\./${worker}["']`), `${worker} is not left as a source path`);
    }
    for (const [name, code] of files) assert.doesNotMatch(code, /(?:from|import\s*\(?)\s*["']@zcashlabs\//, `${name} imports nothing by package name`);
  });
}

test('the package exports its package.json and the browser engine under the browser condition, and the engine package its engine (#200, #391)', async t => {
  const consumer = engineConsumer();
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  const resolved = (conditions = []) => execFileSync(process.execPath, [...conditions.map(c => `--conditions=${c}`), '--input-type=module', '-e',
    "console.log(JSON.stringify([import.meta.resolve('@zcashlabs/zcash.js-voting/engine'), import.meta.resolve('@zcashlabs/zcash.js-voting/package.json')]))"],
  { cwd: consumer, encoding: 'utf8' });
  const [nodeEngine, manifest] = JSON.parse(resolved());
  assert.match(nodeEngine, /\/engine\/node\.js$/);
  assert.match(manifest, /\/zcash\.js-voting\/package\.json$/);
  assert.match(JSON.parse(resolved(['browser']))[0], /\/engine\/browser\.js$/);
  // The engine module is the engine package's (#391), not the voting package's.
  const engine = execFileSync(process.execPath, ['--input-type=module', '-e',
    "console.log(JSON.stringify([import.meta.resolve('@zcashlabs/zcash.js-voting-engine/engine.wasm'), (await import('@zcashlabs/zcash.js-voting-engine')).wasm.href]))"],
  { cwd: consumer, encoding: 'utf8' });
  const [file, located] = JSON.parse(engine);
  assert.match(file, /\/zcash\.js-voting-engine\/engine\.wasm$/);
  assert.equal(located, file);
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', "import.meta.resolve('@zcashlabs/zcash.js-voting/engine.wasm')"],
    { cwd: consumer, stdio: 'ignore' }));
  // Everything the Node engine exports is declared in engine/index.d.ts.
  assert.deepEqual(Object.keys(await import('../../packages/voting/engine/node.js')), ['createEngine']);
});
