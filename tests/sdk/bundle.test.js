// An app bundles the SDK with webpack, without configuration, and gets no warnings:
// Node-only dynamic imports are marked `webpackIgnore` (#215).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repository = resolve(import.meta.dirname, '../..');

test('webpack bundles the SDK entry without warnings (#215)', async t => {
  assert.ok(existsSync(join(repository, 'dist/src/index.js')), 'run npm run build first');
  const consumer = mkdtempSync(join(tmpdir(), 'sdk-webpack-consumer-'));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  mkdirSync(join(consumer, 'node_modules/@zcashlabs'), { recursive: true });
  symlinkSync(repository, join(consumer, 'node_modules/@zcashlabs/zcash.js'), 'dir');
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  writeFileSync(join(consumer, 'entry.mjs'), "export * from '@zcashlabs/zcash.js';\n");

  const { default: webpack } = await import('webpack');
  const compiler = webpack({ mode: 'production', context: consumer, target: ['web', 'es2022'], entry: './entry.mjs', devtool: false,
    optimization: { minimize: false }, performance: { hints: false }, experiments: { outputModule: true },
    output: { path: join(consumer, 'out'), filename: 'entry.js', module: true, library: { type: 'module' } } });
  let stats;
  try { stats = await new Promise((done, fail) => compiler.run((error, result) => (error ? fail(error) : done(result)))); }
  finally { await new Promise(done => compiler.close(done)); }
  const { errors, warnings } = stats.toJson({ all: false, errors: true, warnings: true, moduleTrace: false });
  const describe = list => list.map(({ moduleName, loc, message }) => `${moduleName} ${loc}: ${message.split('\n')[0]}`);
  assert.deepEqual(describe(errors), []);
  assert.deepEqual(describe(warnings), []);
});
