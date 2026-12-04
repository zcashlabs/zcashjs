// Opt-in: the whole voting flow against a live stack (#293), on Node (WASI voting engine)
// and in the simulated React Native environment (voting build of the native host library):
// delegation (ZKP1, with PIR), a vote (ZKP2), its cast on the vote chain, and share delivery
// to the helpers. It needs an open round and a funded account; see tests/README.md for the
// ZCASHJS_VOTING_LIVE_* variables. Without them every test is skipped.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { buildMobileHost } from '../../scripts/build-native-wallet.js';
import { liveInputs, stateDirectory } from './live-flow.mjs';

const root = resolve(import.meta.dirname, '../..');
const inputs = liveInputs();
const skip = inputs.missing.length ? `set ${inputs.missing.join(', ')} (see tests/README.md)` : false;
const runs = {
  node: () => ({ cwd: import.meta.dirname, args: ['live-node-scenario.mjs'], env: {} }),
  'react-native': () => {
    const mobile = buildMobileHost({ voting: true });
    return {
      cwd: join(root, 'tests/react-native'), args: ['--import', './register.mjs', 'voting-live-scenario.mjs'],
      env: { ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'), ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs') },
    };
  },
};

for (const [index, platform] of inputs.platforms.entries()) {
  test(`live: delegation, vote, cast and share delivery (${platform})`, { skip, timeout: 3600000 }, () => {
    assert.ok(runs[platform], `unknown platform ${platform}: use node or react-native`);
    assert.ok(Number.isSafeInteger(inputs.accounts[index]), `ZCASHJS_VOTING_LIVE_ACCOUNTS names no account for ${platform}`);
    assert.ok(existsSync(join(root, 'dist/src/index.js')), 'run npm run build first');
    if (platform === 'node') execFileSync(process.execPath, ['scripts/build-voting-package.js'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
    const state = inputs.stateDir ? stateDirectory(join(resolve(inputs.stateDir), platform)) : mkdtempSync(join(tmpdir(), `zcash-voting-live-${platform}-`));
    try {
      const { cwd, args, env } = runs[platform]();
      const output = execFileSync(process.execPath, [...args, state, String(inputs.accounts[index])], {
        cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: inputs.budgetMs + 1800000, env: { ...process.env, ...env },
      });
      const results = JSON.parse(output.trim().split('\n').at(-1));
      console.error(JSON.stringify(results));
      assert.equal(results.eligibility.eligible, true);
      assert.ok(results.bundles.bundle_count >= 1, 'the account\'s notes make at least one bundle');
      assert.ok(results.pirQueries >= 1, 'the delegation fetched its nullifier proofs privately');
      // The chain took the delegation (ZKP1) and the vote (ZKP2): it verifies both.
      assert.ok(results.casts.length >= 1, `a delegation and vote cast on the vote chain: ${results.passes.join(', ')}`);
      assert.ok(results.sharesDelivered >= 1, `at least one share delivered to a helper: ${results.passes.join(', ')}`);
      assert.ok(['background_share_work_only', 'no_work_left'].includes(results.quiescence), results.quiescence);
    } finally {
      if (!inputs.stateDir) rmSync(state, { recursive: true, force: true });
    }
  });
}
