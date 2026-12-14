// #455 B2: operations.abandon forwards confirmNoExternalSignature for an ordinary
// operation through the real runtime (no mock): omitted, false and true all reach Rust,
// which answers for the unknown operation; a non-boolean is refused before it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWalletClient, defineNetwork } from '@zcashlabs/zcash.js';

test('operations.abandon admits a boolean confirmNoExternalSignature end to end', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('offline'); });
  const network = await defineNetwork({ identity: 'abandon-confirmation-test', genesisHash: '03'.repeat(32),
    parametersFormat: 'zcash-js-network/1', parameters: new TextEncoder().encode('{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}') });
  const wallet = await createWalletClient({ network, storage: { kind: 'memory' },
    confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: true },
    observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, recovery: { mode: 'offline' } });
  try {
    const operationId = '01'.repeat(32);
    const code = async args => {
      try { await wallet.operations.abandon({ operationId, ...args }); } catch (error) { return error.code; }
      assert.fail('an unknown operation cannot be abandoned');
    };
    const native = await code({});
    assert.notEqual(native, 'INVALID_ARGUMENT');
    assert.equal(await code({ confirmNoExternalSignature: false }), native);
    assert.equal(await code({ confirmNoExternalSignature: true }), native);
    assert.equal(await code({ confirmNoExternalSignature: 'yes' }), 'INVALID_ARGUMENT');
  } finally { await wallet.close(); }
});
