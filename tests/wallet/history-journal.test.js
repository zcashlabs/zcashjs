import assert from 'node:assert/strict';
import test from 'node:test';
import { MessagePort } from 'node:worker_threads';
import { createWalletClient } from '@zcashlabs/zcash.js';
import { chain, network, phrase } from './empty-chain-fixture.js';

// Real bundled runtime: the shared binding facade (views.mjs) and the Rust journal reader.
// Only the posted payment_list arguments are rewritten, to drive the facade's field checks (#455).
test('the real binding facade forwards newestFirst to the journal reader for getHistory({ bonsai: true })', async t => {
  const post = MessagePort.prototype.postMessage, lists = [];
  let rewrite;
  MessagePort.prototype.postMessage = function (value, transfer) {
    if (value?.command === 'payment_list' && value.args?.newestFirst !== undefined) {
      if (rewrite) value = { ...value, args: rewrite({ ...value.args }) };
      lists.push(structuredClone({ ...value.args, signal: undefined }));
    }
    return post.call(this, value, transfer);
  };
  t.after(() => { MessagePort.prototype.postMessage = post; });
  const wallet = await createWalletClient({ network, light: chain(), recovery: { mode: 'offline' },
    confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: true },
    observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, storage: { kind: 'memory' } });
  t.after(() => wallet.close());
  const { account, signer } = await wallet.accounts.import({ mnemonic: new TextEncoder().encode(phrase), accountIndex: 0, birthday: 'fullScan' });
  await signer.dispose();
  const accountId = account.id;

  const history = await wallet.getHistory({ accountId, bonsai: true });
  assert.deepEqual(history.bonsai, { coverage: 'incomplete', sent: [], sentTruncated: false });
  assert.equal(lists.at(-1).newestFirst, true, 'the SDK asks the engine for newest first');
  for (const [label, change] of [['false', a => ({ ...a, newestFirst: false })],
    ['omitted', ({ newestFirst: _omit, ...a }) => a]]) {
    rewrite = change;
    assert.deepEqual((await wallet.getHistory({ accountId, bonsai: true })).bonsai.sent, [], `newestFirst ${label} is admitted`);
  }
  rewrite = a => ({ ...a, newestFirst: 'yes' });
  await assert.rejects(wallet.getHistory({ accountId, bonsai: true }), { code: 'INVALID_ARGUMENT' }, 'a non-boolean is refused');
  rewrite = undefined;
  assert.deepEqual((await wallet.getHistory({ accountId, bonsai: true })).bonsai.sent, []);
});
