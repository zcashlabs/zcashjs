// Opt-in local regtest (#455): the React Native guide's MobileWallet (react-native-wallet.md),
// compiled from the markdown, recovering REAL persisted payments after the app was killed, on
// the loopback NU8 stack of tests/integration/pq-stack.mjs (zakurad, ztreamerd through the
// ssh-to-localhost Docker route, the PQ signer's fund tool). The module runs in Node against
// the Node build of the SDK (guide-node-sdk.mjs) with persistent encrypted node-filesystem
// storage; only its imports are stood in (expo-secure-store, AsyncStorage, AppState, ...).
//   1. killed after the proposal reservation committed, before signing: the reopened module
//      reports `review-required` (never `pending` forever), keeps the stored send, retires the
//      proposal on request, and the replacement completes: exactly one payment
//   2. an IDEMPOTENCY_CONFLICT for a stored send is `needs-attention`, and the send stays stored
//   3. killed after signing and dispatch: the same requestId finishes the same payment
//   4. reads that meet the module's own sync writes (retryable STORAGE_BUSY, CURSOR_STALE) are
//      retried: the open, balance and a send under one requestId, which pays once
//
// ZAKURAD=... PQ_SIGNER=... node tests/react-native/guide-recovery-regtest.mjs
// GUIDE=<path to a react-native-wallet.md> runs another version of the guide (for a red run).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';
import { createLightClient, createWalletClient, defineNetwork, encodeNetworkParameters } from '../../dist/src/index.js';
import { J, NU8, PARAMETERS, startStack } from '../integration/pq-stack.mjs';

const ZAKURAD = process.env.ZAKURAD, SIGNER = process.env.PQ_SIGNER;
assert.ok(ZAKURAD && SIGNER, 'Set ZAKURAD and PQ_SIGNER');
const root = resolve(import.meta.dirname, '../..');
const guide = resolve(process.env.GUIDE ?? join(root, 'docs/api/react-native-wallet.md'));
const id = `rn-guide-recovery-${Date.now().toString(36)}`;
const dir = resolve(process.env.EVIDENCE_DIR ?? join(root, '.cache/rn-guide-recovery'), id);
mkdirSync(dir, { recursive: true });
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

// The guide's MobileWallet block, compiled as guide-modules.check.js does, for the Node SDK and
// a regtest network: its endpoint and network come from the harness, its storage is the Node
// build's encrypted node-filesystem (the same key from SecureStore), and Ironwood needs no
// proving parameters.
function compile() {
  const markdown = readFileSync(guide, 'utf8');
  const blocks = [...markdown.matchAll(/^```(?:ts|typescript)[^\n]*\n([\s\S]*?)^```/gm)].map(m => m[1])
    .filter(block => block.includes('export class MobileWallet '));
  assert.equal(blocks.length, 1, 'one block exports MobileWallet');
  const { outputText, diagnostics } = ts.transpileModule(blocks[0], {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, reportDiagnostics: true });
  assert.deepEqual(diagnostics, []);
  const swap = (text, from, to) => { assert.equal(text.split(from).length, 2, `the module has ${from}`); return text.replace(from, to); };
  let code = swap(outputText, /^const ENDPOINT = '[^']+';$/m.exec(outputText)?.[0] ?? '<ENDPOINT>', 'const ENDPOINT = globalThis.__guideEndpoint;');
  code = swap(code, "const NETWORK = 'testnet';", 'const NETWORK = globalThis.__guideNetwork;');
  code = swap(code, "storage: { kind: 'native-filesystem', path, encryptionKey: key },", "storage: { kind: 'node-filesystem', path, encryptionKey: key }, ...globalThis.__guideWalletOptions,");
  code = swap(code, 'proving: nativeProving({ directory: params }),', '');
  code = code.replace(/^(import .* from )'@zcashlabs\/zcash\.js';$/gm,
    (_, head) => `${head}${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'guide-node-sdk.mjs')).href)};`);
  const file = join(dir, 'MobileWallet.mjs');
  writeFileSync(file, code);
  return file;
}

// Stand-ins for the module's imports. SecureStore and AsyncStorage outlive a MobileWallet, as
// they outlive an app process.
const SecureStore = {
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 3, WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, items: new Map(),
  canUseBiometricAuthentication: () => false,
  async getItemAsync(key) { return this.items.get(key) ?? null; },
  async setItemAsync(key, value) { this.items.set(key, value); },
  async deleteItemAsync(key) { this.items.delete(key); },
};
const AsyncStorage = {
  items: new Map(),
  async getItem(key) { return this.items.get(key) ?? null; },
  async setItem(key, value) { this.items.set(key, value); },
};
const SENDS = 'zcash.pending-sends';
const stored = () => JSON.parse(AsyncStorage.items.get(SENDS) ?? '{}');
const path = uri => uri.replace(/^file:\/\//, '');
class File { constructor(...uris) { this.uri = uris.join('/'); } get exists() { return existsSync(path(this.uri)); } }
class Directory extends File {
  create() { mkdirSync(path(this.uri), { recursive: true }); }
  delete() { rmSync(path(this.uri), { recursive: true, force: true }); }
  move(to) { renameSync(path(this.uri), path(to.uri)); }
}
const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
Object.assign(globalThis, { SecureStore, AsyncStorage, File, Directory, AppState,
  Crypto: { getRandomBytes: n => new Uint8Array(randomBytes(n)) },
  entropyToMnemonic: () => { throw Error('not used') }, wordlist: [] });

const steps = [];
async function step(label, run, { soft = false } = {}) {
  try {
    const result = await run();
    steps.push({ label, outcome: 'PASS', result });
    console.log(`PASS ${label} ${J(result).slice(0, 900)}`);
    return result;
  } catch (e) {
    steps.push({ label, outcome: "FAIL", message: e.message, code: e.code, detail: e.detail, stack: e.stack });
    console.log(`FAIL ${label}: ${e.message}`);
    if (!soft) throw e; // a soft step's failure is recorded, and the next step still runs

  }
}

const stack = await startStack({ dir, label: 'rn-guide-recovery', zakurad: ZAKURAD, signer: SIGNER });
const { mine } = stack;
const endpoint = `http://${stack.grpc}`;
try {
  const network = await defineNetwork({ identity: id, genesisHash: stack.genesisHash, ...encodeNetworkParameters(PARAMETERS) });
  let light;
  for (let i = 0; ; i++) {
    try { light = await createLightClient(endpoint, { network }); await light.getTip(); break; }
    catch (e) { if (i > 120) throw e; await delay(500); }
  }
  stack.useLight(light);
  await stack.tipSync();
  const confirmations = { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false };
  Object.assign(globalThis, { __guideEndpoint: endpoint, __guideNetwork: network,
    __guideWalletOptions: { confirmations, transportOptions: { timeoutMs: 30_000 } } });
  const appDir = join(dir, 'app');
  const walletPath = join(appDir, 'wallet');
  mkdirSync(appDir, { recursive: true });
  const key = randomBytes(32);
  SecureStore.items.set('zcash.storage-key', key.toString('hex'));
  SecureStore.items.set('zcash.mnemonic', PHRASE);
  const phrase = () => new TextEncoder().encode(PHRASE);

  // The app's wallet, prepared as a restore would, with Ironwood funds: a Bonsai coinbase payment
  // moved to the account's own Ironwood receiver. Then closed: the module opens it.
  const { ironwood, fundingOp } = await step('bootstrap: an account with spendable Ironwood funds', async () => {
    const wallet = await createWalletClient(endpoint, { network, confirmations,
      storage: { kind: 'node-filesystem', path: walletPath, encryptionKey: new Uint8Array(key) } });
    try {
      await wallet.sync();
      const { account, signer } = await wallet.accounts.create({ mnemonic: phrase() }); // the seed's first account
      await signer.dispose();
      const bonsai = await wallet.addresses.bonsai({ accountId: account.id, mnemonic: phrase(), pqOnly: true });
      const ironwood = (await wallet.addresses.next({ accountId: account.id,
        request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } })).address;
      await stack.fund(bonsai.address, 3_000_000, 'w1');
      await mine(2);
      await wallet.sync({ bonsai: { accounts: [account.id], discovery: 'public' } });
      const proposal = await wallet.propose({ accountId: account.id, to: ironwood, amount: 2_000_000n, funding: 'bonsai',
        idempotencyKey: `${id}-fund` })
        .catch(e => { throw Object.assign(e, { message: `propose: ${e.message}` }); });
      await wallet.bonsai.sign({ paymentId: proposal.operationId, funding: [], mnemonic: phrase() })
        .catch(e => { throw Object.assign(e, { message: `sign: ${e.message}` }); });
      await wallet.sync({ bonsai: { accounts: [account.id], discovery: 'public' } });
      await wallet.broadcast({ operationId: proposal.operationId })
        .catch(e => { throw Object.assign(e, { message: `broadcast: ${e.message}` }); });
      await mine(2);
      await wallet.sync();
      const { amounts } = await wallet.getBalance({ accountId: account.id });
      assert.ok(amounts.ironwood.spendable >= 1_000_000n, J(amounts));
      return { ironwood, fundingOp: proposal.operationId, spendable: amounts.ironwood.spendable };
    } finally { await wallet.close(); }
  });

  const { MobileWallet } = await import(pathToFileURL(compile()).href);
  /** One app process: a MobileWallet started in the foreground and synced. */
  async function launch(faults) {
    globalThis.__guideSendFaults = faults;
    const states = [];
    const app = new MobileWallet(appDir, state => states.push(state));
    await app.start();
    assert.ok(app.current, `opened: ${J(states)}`);
    for (let i = 0; !states.some(s => s.kind === 'synced'); i++) {
      if (i > 600) throw Error(`never synced: ${J(states.slice(-3))}`);
      await delay(200);
    }
    return app;
  }
  /** Every payment operation; a list racing the watcher's writes (CURSOR_STALE) is read again. */
  async function operations(app) {
    for (let i = 0; ; i++) {
      try { return (await app.current.operations.list({ limit: 200 })).items; }
      catch (e) { if (e.code !== 'CURSOR_STALE' || i > 20) throw e; await delay(500); }
    }
  }
  /** The harness's own wallet calls inside a fault: again while the watcher is catching up. */
  async function settled(call) {
    for (let i = 0; ; i++) {
      try { return await call(); } catch (e) {
        if (!(e.retryable || e.code === 'SYNC_REQUIRED') || i > 10) throw e;
        await delay(1000);
      }
    }
  }
  /** Mines a block now and then until `pending` settles: the wait needs a confirmation. */
  async function mining(pending) {
    let done = false;
    const settled = pending.finally(() => { done = true; });
    while (!done) { await Promise.race([settled.catch(() => {}), delay(3000)]); if (!done) await mine(1); }
    return settled;
  }

  const staleKey = `${id}-stale`;
  let staleOp;
  await step('1a. killed after the reservation committed, before signing', async () => {
    let reached, broke;
    const killed = new Promise((r, f) => { reached = r; broke = f; });
    const app = await launch([async (wallet, input) => {
      // The real wallet.send's first step, then the process dies: nothing after it runs.
      const proposal = await settled(() => wallet.propose({ accountId: input.accountId, to: input.to, amount: input.amount,
        idempotencyKey: input.idempotencyKey })).catch(e => { broke(e); throw e; });
      reached(proposal.operationId);
      return new Promise(() => {});
    }]);
    void app.send(ironwood, '0.002', staleKey);
    staleOp = await killed;
    await app.stop();
    const state = await (async () => {
      const wallet = await createWalletClient(endpoint, { network, confirmations,
        storage: { kind: 'node-filesystem', path: walletPath, encryptionKey: new Uint8Array(key) } });
      try { return await wallet.operations.get({ operationId: staleOp }); } finally { await wallet.close(); }
    })();
    assert.equal(state.phase, 'proposed', 'a real, persisted proposal');
    assert.ok(state.steps.every(s => s.txid === null), 'nothing signed');
    assert.deepEqual(Object.keys(stored()), [staleKey]);
    return { operationId: staleOp, phase: state.phase };
  });

  const app = await launch([]);
  await step('1b. reopened: the stored send is review-required, not pending forever', async () => {
    assert.deepEqual(app.inFlight.sends.map(s => s.requestId), [staleKey]);
    const first = await app.send(ironwood, '0.002', staleKey);
    const again = await app.send(ironwood, '0.002', staleKey);
    assert.deepEqual(first, { kind: 'review-required', operationId: staleOp }, J(first));
    assert.deepEqual(again, first, 'the same answer on a retry');
    assert.deepEqual(Object.keys(stored()), [staleKey], 'kept until the user resolves it');
    return { first, again };
  }, { soft: true });
  await step('2. an IDEMPOTENCY_CONFLICT keeps the stored send and needs attention', async () => {
    const conflict = await app.send(ironwood, '0.003', staleKey);
    assert.equal(conflict.kind, 'needs-attention', J(conflict));
    assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
    assert.deepEqual(stored()[staleKey], { requestId: staleKey, to: ironwood, zec: '0.002' }, 'its first payment, kept');
    return { conflict };
  }, { soft: true });
  const replacementKey = `${id}-replacement`;
  let replacementOp;
  await step('1c. retire, approve the replacement, exactly one payment', async () => {
    const retired = await app.retire(staleKey, staleOp);
    assert.equal(retired.phase, 'abandoned');
    assert.deepEqual(stored(), {});
    const sent = await mining(app.send(ironwood, '0.002', replacementKey));
    assert.equal(sent.kind, 'confirmed', J(sent));
    assert.equal(sent.txids.length, 1);
    assert.deepEqual(stored(), {});
    const items = await operations(app);
    const mine_ = items.filter(o => o.operationId !== fundingOp);
    assert.deepEqual(mine_.map(o => o.phase).sort(), ['abandoned', 'complete'], J(mine_));
    replacementOp = mine_.find(o => o.phase === 'complete').operationId;
    assert.equal(mine_.find(o => o.phase === 'abandoned').operationId, staleOp);
    return { retired: retired.phase, sent, operations: mine_.map(o => [o.operationId, o.phase]) };
  });
  await app.stop();

  const signedKey = `${id}-signed`;
  await step('3. killed after signing and dispatch: the same requestId finishes the same payment', async () => {
    let reached, broke;
    const killed = new Promise((r, f) => { reached = r; broke = f; });
    const first = await launch([async (wallet, input) => {
      const pending = await settled(() => wallet.send(input)).catch(e => { broke(e); throw e; }); // signed and dispatched
      reached(pending.operationId);
      return new Promise(() => {});                   // killed before the module saw it
    }]);
    // The replacement's change confirms first: the module spends what it reports spendable.
    for (let i = 0; Number((await first.balance())?.spendable ?? 0) < 0.002; i++) {
      if (i > 60) throw Error('the change never became spendable');
      await mine(1);
      await delay(1000);
    }
    void first.send(ironwood, '0.001', signedKey);
    const signedOp = await killed;
    await first.stop();
    const again = await launch([]);
    assert.deepEqual(again.inFlight.sends.map(s => s.requestId), [signedKey]);
    const sent = await mining(again.send(ironwood, '0.001', signedKey));
    assert.equal(sent.kind, 'confirmed', J(sent));
    const items = await operations(again);
    const ops = items.filter(o => ![fundingOp, staleOp, replacementOp].includes(o.operationId));
    assert.deepEqual(ops.map(o => [o.operationId, o.phase]), [[signedOp, 'complete']], 'one payment, the signed one');
    assert.deepEqual(stored(), {});
    await again.stop();
    return { signedOp, sent };
  });
  await step('4. a read that meets the watcher\'s writes (retryable STORAGE_BUSY, CURSOR_STALE) is retried', async () => {
    const before = new Set((await (async () => {
      const wallet = await createWalletClient(endpoint, { network, confirmations,
        storage: { kind: 'node-filesystem', path: walletPath, encryptionKey: new Uint8Array(key) } });
      try { return (await wallet.operations.list({ limit: 200 })).items; } finally { await wallet.close(); }
    })()).map(o => o.operationId));
    globalThis.__guideBusy = { list: 2, getBalance: 2 };
    const app = await launch([]);                       // the open's listing fails twice, then reads
    assert.deepEqual([app.inFlight.sends, app.inFlight.lost], [[], []]); // the open listed its operations
    for (let i = 0; Number((await app.balance())?.spendable ?? 0) < 0.002; i++) {
      if (i > 60) throw Error('the change never became spendable');
      await mine(1);
      await delay(1000);
    }
    const retryKey = `${id}-retry`;
    globalThis.__guideBusy = { send: 2 };
    const sent = await mining(app.send(ironwood, '0.001', retryKey));
    assert.equal(sent.kind, 'confirmed', J(sent));
    assert.deepEqual(globalThis.__guideBusy, { send: 0 }, 'every injected failure was met');
    const added = (await operations(app)).filter(o => !before.has(o.operationId));
    assert.deepEqual(added.map(o => o.phase), ['complete'], 'one payment');
    assert.deepEqual(stored(), {});
    globalThis.__guideBusy = undefined;
    await app.stop();
    return { sent, operations: added.map(o => [o.operationId, o.phase]) };
  });
} catch (e) {
  if (!steps.some(s => s.message === e.message)) {
    steps.push({ label: 'harness', outcome: 'FAIL', message: e.stack });
    console.log('HARNESS FAIL', e.stack);
  }
} finally {
  await stack.stop();
  writeFileSync(`${dir}/results.json`, J({ id, guide, steps }) + '\n');
  console.log(`Evidence: ${dir}/results.json`);
  process.exit(steps.length && steps.every(s => s.outcome !== 'FAIL') ? 0 : 1);
}
