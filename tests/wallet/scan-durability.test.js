import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessagePort } from 'node:worker_threads';
import { createWalletClient } from '@zcashlabs/zcash.js';
import { chain, network, phrase, tip } from './empty-chain-fixture.js';

// Real bundled native owner and filesystem database; only the empty chain is synthetic.
test('real native scan batches transfer to the worker, survive committed cancellation and reopen', async t => {
  const path = await mkdtemp(join(tmpdir(), 'zcash-scan-durability-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const post = MessagePort.prototype.postMessage, ingests = [];
  let dispatched;
  MessagePort.prototype.postMessage = function (value, transfer) {
    const result = post.call(this, value, transfer);
    if (value?.command === 'scan_ingest_batch') {
      ingests.push({ blocks: value.args.blocks.length, transferred: transfer?.length ?? 0,
        detached: value.args.blocks.every(block => block.byteLength === 0) });
      dispatched?.();
    }
    return result;
  };
  t.after(() => { MessagePort.prototype.postMessage = post; });
  const control = { ranges: [] };
  // 16-block batches: the default (1000) would take the 40-block chain in one (#430).
  const open = () => createWalletClient({ network, light: chain(control), recovery: { mode: 'offline' }, runtime: { scanBatchSize: 16 },
    confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: true },
    observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, storage: { kind: 'node-filesystem', path } });
  let wallet = await open(), interrupted;
  try {
    const mnemonic = new TextEncoder().encode(phrase);
    const { signer } = await wallet.accounts.import({ mnemonic, accountIndex: 0, birthday: 'fullScan' });
    await signer.dispose();
    // Abort while the first native ingest is in flight: it commits, the caller sees cancellation.
    const controller = new AbortController();
    dispatched = () => { dispatched = undefined; controller.abort(); };
    const stopped = await wallet.sync({ signal: controller.signal });
    assert.equal(stopped.activity, 'stopped');
    assert.equal(stopped.targetReached, false);
    interrupted = (await wallet.getSyncStatus()).scan;
  } finally { await wallet.close(); }
  assert.equal(ingests.length, 1, 'cancellation stops after the in-flight ingest');
  assert.equal(interrupted.maxScannedHeight, ingests[0].blocks, 'in-flight ingest committed despite cancellation');

  wallet = await open();
  try {
    const reopened = (await wallet.getSyncStatus()).scan;
    assert.equal(reopened.maxScannedHeight, interrupted.maxScannedHeight, 'committed batch survives reopen');
    const status = await wallet.sync({ signal: AbortSignal.timeout(120000) });
    assert.equal(status.targetReached, true);
    assert.equal(status.scan.fullyScannedHeight, tip);
  } finally { await wallet.close(); }
  const scannedBlocks = ingests.reduce((n, i) => n + i.blocks, 0);
  assert.ok(ingests.length >= 3, `multiple batches: ${JSON.stringify(ingests)}`);
  assert.ok(ingests.every(i => i.transferred === i.blocks + 1 && i.detached), `owned copies transferred: ${JSON.stringify(ingests)}`);

  const before = ingests.length;
  wallet = await open();
  try {
    const state = (await wallet.getSyncStatus()).scan;
    assert.equal(state.fullyScannedHeight, tip, 'completed scan survives reopen');
    assert.equal((await wallet.sync({ signal: AbortSignal.timeout(60000) })).targetReached, true);
  } finally { await wallet.close(); }
  assert.equal(ingests.length, before, 'reopened complete wallet does not rescan committed blocks');
  t.diagnostic(JSON.stringify({ ingests, scannedBlocks, interruptedAt: interrupted.maxScannedHeight }));
});
