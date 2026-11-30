// @zcashlabs/zcash.js-voting on Node: the wallet and voting on the voting engine
// built for wasm32-wasip1-threads, hosted by @zcashlabs/zcash.js-voting/engine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { buildVotingEngine } from '../../scripts/build-native-wallet.js';

const root = resolve(import.meta.dirname, '../..');

test('voting runs on Node in the voting engine with JavaScript serving its network', { timeout: 3600000 }, () => {
  assert.ok(existsSync(join(root, 'dist/src/index.js')), 'run npm run build first');
  const wasm = buildVotingEngine();
  const output = execFileSync(process.execPath, ['node-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000,
    env: { ...process.env, ZAKURA_VOTING_WASM: wasm },
  });
  const results = JSON.parse(output.trim().split('\n').at(-1));
  assert.equal(results.quiescence, 'needs_bundle_setup');
  assert.equal(results.driverRequests, 0);
  assert.ok(results.proposals > 0);
  assert.equal(results.secondOwner, 'STORAGE_BUSY');
  assert.ok(results.outsideRoot, 'a path through a symlink out of the engine root is refused');
  assert.deepEqual(results.outsideFiles, []);
  assert.deepEqual(results.files, ['plain', 'wallet']);
  assert.ok(results.walletFiles.includes('voting.db') && !results.walletFiles.some(name => /-(wal|shm)$/.test(name)), results.walletFiles.join());
  assert.equal(results.votingHeader, 'ZJSWENC1\x03', 'voting.db encrypted with the wallet key');
  assert.equal(results.encryptedElsewhere, 'INVALID_ARGUMENT');
  assert.deepEqual(results.secondEngine, { inOwnRoot: true, inFirstRoot: false });
});
