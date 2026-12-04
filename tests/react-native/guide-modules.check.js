// The copyable React Native modules in the guide, run rather than only typechecked (#370):
// MobileWallet (react-native-wallet.md), VotingSession (voting.md) and ForegroundWallet
// (platforms.md), taken from the markdown, compiled as an app's bundler would, and run in
// the simulated React Native environment against the voting build of the native host
// library, with stand-ins for the Expo modules and AppState (guide-modules-scenario.mjs).
// Offline by default. ZCASHJS_GUIDE_LIVE=1 also restores and creates MobileWallet accounts
// on testnet (testnet.zec.rocks): a recent birthday, a full sync and a refused send.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';
import { buildMobileHost } from '../../scripts/build-native-wallet.js';

const root = resolve(import.meta.dirname, '../..');
const modules = {
  MobileWallet: 'docs/api/react-native-wallet.md',
  VotingSession: 'docs/api/voting.md',
  ForegroundWallet: 'docs/api/platforms.md',
};
const packages = {
  '@zcashlabs/zcash.js': join(root, 'dist/react-native/index.js'),
  '@zcashlabs/zcash.js-voting': join(root, 'packages/voting/index.js'),
};

/** The ```ts block of `page` that exports `name`, compiled to JavaScript with its imports resolved. */
function extract(name, page) {
  const markdown = readFileSync(join(root, page), 'utf8');
  const blocks = [...markdown.matchAll(/^```(?:ts|typescript)[^\n]*\n([\s\S]*?)^```/gm)]
    .map(match => match[1]).filter(block => block.includes(`export class ${name} `));
  assert.equal(blocks.length, 1, `${page}: one block exports ${name}`);
  // `declare`d stand-ins for the app's imports compile to nothing: the scenario provides them.
  const { outputText, diagnostics } = ts.transpileModule(blocks[0], {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, reportDiagnostics: true,
  });
  assert.deepEqual(diagnostics, [], `${page}: ${name} compiles`);
  // A module's own endpoint is kept for the live run; offline, the scenario names its own.
  return outputText.replace(/^const ENDPOINT = ('[^']+');$/m, 'const ENDPOINT = globalThis.__guideEndpoint ?? $1;').replace(/^(import .* from )'([^']+)';$/gm, (_, head, specifier) => {
    assert.ok(packages[specifier], `${page}: ${name} imports ${specifier}, which the scenario does not provide`);
    return `${head}${JSON.stringify(pathToFileURL(packages[specifier]).href)};`;
  });
}

function run(t, live) {
  assert.ok(existsSync(packages['@zcashlabs/zcash.js']), 'run npm run build first');
  const proving = join(root, '.cache/proving');
  assert.ok(existsSync(join(proving, 'sapling-spend.params')), 'run npm run build first (fetches the Sapling parameters)');
  // The voting build carries the wallet too: one host library serves all three modules.
  const mobile = buildMobileHost({ voting: true });
  const compiled = mkdtempSync(join(tmpdir(), 'zcash-rn-guide-'));
  t.after(() => rmSync(compiled, { recursive: true, force: true }));
  for (const [name, page] of Object.entries(modules)) writeFileSync(join(compiled, `${name}.mjs`), extract(name, page));
  const output = execFileSync(process.execPath, ['--import', './register.mjs', 'guide-modules-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: live ? 3000000 : 600000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs'), ZAKURA_GUIDE_MODULES: compiled,
      ZAKURA_PROVING_DIR: proving, ZAKURA_GUIDE_LIVE: live ? '1' : '' },
  });
  return JSON.parse(output.trim().split('\n').at(-1));
}

test('the guide\'s React Native modules run against the native library', { timeout: 1800000 }, t => {
  const results = run(t, false);
  assert.deepEqual(results.foreground, {
    opened: true, inactiveKeptOpen: true, closedInBackground: true, keepAlive: 2, filesReleased: true,
    reopened: true, quickReturn: true, disposed: true, storageBusy: 0,
  });
  assert.deepEqual(results.wallet.first, {
    states: ['opening', 'needs-account'], orphanRemoved: true, keyHex: 64, keyClass: 'after-first-unlock',
    restoreOffline: 'TRANSPORT_ERROR',
  });
  assert.deepEqual(results.wallet.account, {
    receive: 'SYNC_REQUIRED', balance: null, cancelled: { kind: 'cancelled' }, paramsDownloaded: 2,
    send: { kind: 'failed', code: 'SYNC_REQUIRED' }, prompts: 2,
    inactiveKeptOpen: true, closedInBackground: true, filesReleased: true, reopenedWithAccount: true,
    afterBiometricChange: { kind: 'needs-mnemonic' }, relinkWrong: 'ACCOUNT_KEY_MISMATCH',
    relink: { deletedFirst: true, requireAuthentication: true, valid: true },
    sendAfterRelink: { kind: 'failed', code: 'SYNC_REQUIRED' }, promptsAfterRelink: 0,
    stopped: 'closed', storageBusy: 0,
  });
  assert.deepEqual(results.voting, {
    resumedEmpty: true, hotkeyClass: 'after-first-unlock', remembered: true, ballotStatus: 'Offline: will retry',
    resumed: 'Open the ballot to finish voting', closed: true,
  });
});

test('live: MobileWallet restores and creates accounts on testnet', {
  timeout: 3600000, skip: process.env.ZCASHJS_GUIDE_LIVE === '1' ? false : 'set ZCASHJS_GUIDE_LIVE=1 (uses testnet.zec.rocks)',
}, t => {
  const { live } = run(t, true);
  for (const kind of ['restored', 'created']) {
    assert.equal(live[kind].synced, true, kind);
    assert.ok(live[kind].address.startsWith('utest1'), kind);
    assert.equal(live[kind].balance, '0', kind);
  }
  assert.deepEqual(live.restored.send, { kind: 'failed', code: 'INSUFFICIENT_FUNDS' });
});
