// The copyable React Native modules in the guide, run rather than only typechecked (#370):
// MobileWallet (react-native-wallet.md), VotingSession (voting.md), ForegroundWallet
// (platforms.md) and openWallet (upgrading.md, #424), taken from the markdown, compiled as an app's bundler would, and run in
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
  openWallet: 'docs/api/upgrading.md',
};
const packages = {
  '@zcashlabs/zcash.js': join(import.meta.dirname, 'guide-sdk.mjs'),
  '@zcashlabs/zcash.js-voting': join(root, 'packages/voting/index.js'),
};

/** The ```ts block of `page` that exports `name`, compiled to JavaScript with its imports resolved. */
function extract(name, page, sdk = packages) {
  const markdown = readFileSync(join(root, page), 'utf8');
  const blocks = [...markdown.matchAll(/^```(?:ts|typescript)[^\n]*\n([\s\S]*?)^```/gm)]
    .map(match => match[1])
    .filter(block => block.includes(`export class ${name} `) || block.includes(`export async function ${name}(`));
  assert.equal(blocks.length, 1, `${page}: one block exports ${name}`);
  // `declare`d stand-ins for the app's imports compile to nothing: the scenario provides them.
  const { outputText, diagnostics } = ts.transpileModule(blocks[0], {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, reportDiagnostics: true,
  });
  assert.deepEqual(diagnostics, [], `${page}: ${name} compiles`);
  // A module's own endpoint is kept for the live run; offline, the scenario names its own. Voting
  // fetches its configs natively unless given a fetch: offline, the scenario serves them.
  const voting = /createVoting\(wallet, \{ /g;
  if (name === 'VotingSession') assert.equal(outputText.match(voting)?.length, 1, `${page}: ${name} calls createVoting once`);
  return outputText.replace(/^const ENDPOINT = ('[^']+');$/m, 'const ENDPOINT = globalThis.__guideEndpoint ?? $1;')
    .replace(voting, 'createVoting(wallet, { fetch: globalThis.__guideVotingFetch, ').replace(/^(import .* from )'([^']+)';$/gm, (_, head, specifier) => {
    assert.ok(sdk[specifier], `${page}: ${name} imports ${specifier}, which the scenario does not provide`);
    return `${head}${JSON.stringify(pathToFileURL(sdk[specifier]).href)};`;
  });
}

function run(t, live) {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  // The voting build carries the wallet too: one host library serves all three modules.
  const mobile = buildMobileHost({ voting: true });
  const compiled = mkdtempSync(join(tmpdir(), 'zcash-rn-guide-'));
  t.after(() => rmSync(compiled, { recursive: true, force: true }));
  for (const [name, page] of Object.entries(modules)) writeFileSync(join(compiled, `${name}.mjs`), extract(name, page));
  // upgrading.md's openWallet again, with an SDK built for another native revision: the same
  // bundle with its pinned revision replaced, as in upgrade-scenario.mjs.
  const source = readFileSync(join(root, 'dist/react-native/index.js'), 'utf8');
  const pinned = /expectedNativeRevision = "([a-f0-9]{40})"/.exec(source);
  assert.ok(pinned, 'the bundle pins a native revision');
  const other = join(compiled, 'other-revision.mjs');
  writeFileSync(other, source.replaceAll(`"${pinned[1]}"`, `"${'0'.repeat(40)}"`));
  writeFileSync(join(compiled, 'openWalletOtherRevision.mjs'),
    extract('openWallet', modules.openWallet, { '@zcashlabs/zcash.js': other }));
  const output = execFileSync(process.execPath, ['--import', './register.mjs', 'guide-modules-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: live ? 3000000 : 600000,
    env: { ...process.env, ZAKURA_NATIVE_BRIDGE: join(mobile, 'host/zcashjs-native-bridge'),
      ZAKURA_FIFO_TRANSPORT: join(mobile, 'js/fifo-transport.mjs'), ZAKURA_GUIDE_MODULES: compiled,
      ZAKURA_GUIDE_LIVE: live ? '1' : '' },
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
    states: ['opening', 'needs-account'], keyHex: 64, keyClass: 'after-first-unlock', walletCreated: true,
    createOffline: 'TRANSPORT_ERROR', restoreOffline: 'TRANSPORT_ERROR',
    locked: { states: ['opening', 'error'], walletKept: true, keyKept: true },
    lost: { states: ['opening', 'needs-recovery'], setAside: 1, lostSends: ['payment-0'], resumable: 0, storedAfter: 0,
      journalKept: true, newWallet: true, newKey: true, discarded: true },
  });
  assert.deepEqual(results.wallet.account, {
    opened: true, receive: 'SYNC_REQUIRED', balance: null,
    balances: [{ total: '0.0225', spendable: '0.002', legacyOrchard: true },
      { total: '0.00375', spendable: '0.002', legacyOrchard: false }],
    cancelled: { kind: 'cancelled' },
    send: { kind: 'failed', code: 'SYNC_REQUIRED' }, paramsDownloaded: false, prompts: 2,
    inactiveKeptOpen: true, closedInBackground: true, filesReleased: true, reopenedWithAccount: true,
    afterBiometricChange: { kind: 'needs-mnemonic' }, relinkWrong: 'ACCOUNT_KEY_MISMATCH',
    relink: { deletedFirst: true, requireAuthentication: true, valid: true },
    sendAfterRelink: { kind: 'failed', code: 'SYNC_REQUIRED' }, promptsAfterRelink: 0,
    storedAfterFinal: 0,
    pending: { kind: 'pending', operationId: 'op-1', code: 'TIMEOUT' }, pendingKey: 'payment-2',
    pendingStored: { requestId: 'payment-2', sameTo: true, zec: '0.001', operationId: 'op-1' },
    invalidated: { kind: 'paused' }, reopen: { states: ['closed', 'opening'], reopened: true, again: false },
    invalidatedAgain: { kind: 'paused' }, stopped: 'closed', storageBusy: 0,
  });
  // A relaunch after a kill (#423): the stored sends come back, and finishing one with its
  // requestId continues the same payment (one payment, op-1) and clears it; the paused one stays.
  assert.deepEqual(results.wallet.relaunch, {
    sends: ['payment-2', 'payment-3'], operations: 0, lost: 0, operationId: 'op-1',
    resumed: { kind: 'confirmed', txids: ['tx-1'] }, payments: 1, storedFirst: [true, true],
    storedAfter: ['payment-3'], sendsAfter: ['payment-3'],
  });
  assert.deepEqual(results.voting, {
    openOffline: 'Offline: voting opens when back online', voteOffline: 'Offline: try again when back online',
    sharedWallet: true, hotkeyClass: 'when-unlocked', hotkeyBytes: 64, mnemonicPrompts: 1, remembered: true,
    // getTreeState offline is the light client's TRANSPORT_ERROR (a ZcashError): offline, as voting's own.
    ballotStatus: 'Offline: try again when back online',
    closedWithWallet: true, resumed: 'Open the ballot to finish voting', reopenedShared: true, storageBusy: 0, closed: true,
  });
  assert.deepEqual(results.upgrade, { opened: 'open', reopened: 'open', otherRevision: 'update-app' });
});

test('live: MobileWallet restores and creates accounts on testnet', {
  timeout: 3600000, skip: process.env.ZCASHJS_GUIDE_LIVE === '1' ? false : 'set ZCASHJS_GUIDE_LIVE=1 (uses testnet.zec.rocks)',
}, t => {
  const { live } = run(t, true);
  for (const kind of ['restored', 'created']) {
    assert.equal(live[kind].synced, true, kind);
    assert.ok(live[kind].address.startsWith('utest1'), kind);
    assert.deepEqual(live[kind].balance, { total: '0', spendable: '0', legacyOrchard: false }, kind);
  }
  assert.deepEqual(live.restored.send, { kind: 'failed', code: 'INSUFFICIENT_FUNDS' });
});
