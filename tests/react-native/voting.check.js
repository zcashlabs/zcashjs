// @zcashlabs/zcash.js-voting on the React Native build, against the voting build of
// the native engine (host library), without WebAssembly.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { buildMobileHost } from '../../scripts/build-native-wallet.js';

const root = resolve(import.meta.dirname, '../..');

test('voting runs in the wallet\'s native engine with JavaScript serving its network', { timeout: 1800000 }, () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const mobile = buildMobileHost({ voting: true });
  const output = execFileSync(process.execPath, ['--import', './register.mjs', 'voting-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'), ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs') },
  });
  const results = JSON.parse(output.trim().split('\n').at(-1));
  assert.equal(results.quiescence, 'needs_bundle_setup');
  assert.equal(results.driverRequests, 0);
  assert.ok(results.proposals > 0);
  assert.equal(results.withoutEngine, 'RUNTIME_UNAVAILABLE');
  // A background task's cold open, one trackShares pass and close: nothing cast, so nothing pending.
  assert.deepEqual(results.backgroundPass, { cancelled: false, nextDelay: null, unconfirmed: 0 });
  assert.equal(results.votingHeader, 'ZJSWENC1\x03', 'voting.db encrypted with the wallet key');
});
