// downloadProvingParameters on the React Native build against the native host
// library: verified cold downloads, bundled parameters, every failure leaving no
// unverified file behind (#67), and interrupted downloads resuming (#285).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { buildMobileHost } from '../../scripts/build-native-wallet.js';

const root = resolve(import.meta.dirname, '../..');

test('React Native proving parameters download verified and fail closed', { timeout: 1800000 }, () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const proving = join(root, '.cache/proving');
  assert.ok(existsSync(join(proving, 'sapling-spend.params')), 'run npm run build first (fetches the Sapling parameters)');
  const mobile = buildMobileHost();
  const output = execFileSync(process.execPath, ['--import', './register.mjs', 'proving-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000,
    env: { ...process.env, ZAKURA_PROVING_DIR: proving, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs') },
  });
  const results = JSON.parse(output.trim().split('\n').at(-1));
  assert.deepEqual(results.cold, { requests: 2, again: 0, parts: 0 });
  assert.deepEqual(results.buffered, { requests: 2, ok: true });
  assert.deepEqual(results.bundled, { requests: 0 });
  for (const kind of ['corrupt', 'truncated', 'oversized']) assert.deepEqual(results[kind], { failure: 'ASSET_INTEGRITY', files: 0 }, kind);
  assert.deepEqual(results.http, { failure: 'ASSET_UNAVAILABLE', files: 0 });
  assert.deepEqual(results.cancelled.files, ['sapling-spend.params.part']);
  assert.equal(results.cancelled.part, 5 << 20);
  assert.equal(results.cancelled.failure, 'ABORTED');
  assert.deepEqual(results.fetchAborted, { failure: 'ABORTED', files: 0 });
  assert.equal(results.badSignal, 'INVALID_ARGUMENT');
  // Resumed from the .part with a range request, from its last 4 MiB sync point (#376);
  // a server ignoring Range starts over (#285).
  assert.deepEqual(results.resumed, { requests: 2, ranges: [`sapling-spend.params ${4 << 20}`], valid: true, parts: 0 });
  assert.deepEqual(results.rangeIgnored, { requests: 2, ranges: 1, valid: true, parts: 0 });
  assert.deepEqual(results.stalePart, { failure: 'ASSET_INTEGRITY', files: 0 });
  assert.deepEqual(results.repaired, { requests: 2, valid: true });
  assert.deepEqual(results.memoryWarning, { hook: 'function', unloads: 1 });
});
