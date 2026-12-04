// The documented voting flow (packages/voting/README.md "Flow", docs/api/voting.md "Vote"),
// written in TypeScript against the published types, type-checks under strict settings (#192).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { engineConsumer } from './bundle-engine.js';

const repository = resolve(import.meta.dirname, '../..');
const FLOW = `
import { createWalletClient, createLightClient } from '@zcashlabs/zcash.js';
import { createVoting, RoundStatus, type Round, type RoundParams, type Eligibility, type BundleLayout } from '@zcashlabs/zcash.js-voting';
import { createEngine } from '@zcashlabs/zcash.js-voting/engine';

declare const endpoint: string, mnemonic: string;
const engine = await createEngine({ root: '/srv/voting' });
const wallet = await createWalletClient(endpoint, {
  network: 'testnet', storage: { kind: 'native-filesystem', path: '/wallet' }, runtime: { engine },
});
const light = await createLightClient(endpoint, { network: 'testnet' });
const voting = await createVoting(wallet, {
  engine, config: 'https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:00', network: 'testnet', walletId: 'main',
});
const unpinned = await createVoting(wallet, { engine, config: 'http://localhost/static.json', allowUnpinnedConfig: true,
  network: 'regtest', walletId: 'dev' });
await unpinned.close();

const [{ roundId }] = voting.rounds();
const controller = new AbortController();
const round: Round = await voting.round(roundId, { signal: controller.signal });
const params: RoundParams = round.roundParams;
const id: string = params.vote_round_id;
const height: number = round.roundParams.snapshot_height;
const firstOption: number = round.proposals[0].options[0].index;
const hotkey = await voting.generateHotkey();

await voting.ballot(roundId, round.proposals.map(p => ({ proposalId: p.id, option: 0 })), { signal: controller.signal });
let report = await voting.advance(roundId, { hotkeySecret: hotkey.secret });
const kind: string = report.quiescence.kind;
const open: boolean = round.status === RoundStatus.ACTIVE;

const [{ id: accountId }] = await wallet.accounts.list();
const treeState = (await light.getTreeState({ height: round.roundParams.snapshot_height })).encoded;
const signerToken = await voting.signer(accountId, mnemonic);
const eligibility: Eligibility = await voting.eligibility(roundId, { accountId, treeState, signal: controller.signal });
const layout: BundleLayout = await voting.setupBundles(roundId, { accountId, treeState });
report = await voting.advance(roundId, {
  hotkeySecret: hotkey.secret,
  delegation: { accountId, signerToken, treeState },
  signal: controller.signal,
});
await voting.close();
export { id, height, firstOption, kind, open, eligibility, layout };
`;

test('the documented voting flow type-checks (#192)', t => {
  assert.ok(existsSync(join(repository, 'dist/src/index.d.ts')), 'run npm run build first');
  const consumer = engineConsumer();
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  writeFileSync(join(consumer, 'flow.ts'), FLOW);
  writeFileSync(join(consumer, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'nodenext', lib: ['ES2022', 'DOM'], types: [],
      strict: true, exactOptionalPropertyTypes: true, noEmit: true },
    files: ['flow.ts'],
  }));
  try {
    execFileSync(process.execPath, [join(repository, 'node_modules/typescript/bin/tsc'), '-p', consumer], { encoding: 'utf8' });
  } catch (error) { assert.fail(error.stdout || error.message); }
});
