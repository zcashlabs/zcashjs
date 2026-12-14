import assert from 'node:assert/strict';
import test from 'node:test';
import { createLightClient, createWalletClient, defineNetwork, encodeNetworkParameters } from '@zcashlabs/zcash.js';
import { blockBytes, tipBytes, bytesField, scalar, concat, revision } from '../clients/light-chain-reads-fixtures.js';
import { networkBinding } from '../../dist/src/network.js';

// Real bundled runtime: the shared binding facade (views.mjs) and Rust, on an empty NU8
// regtest chain served in-process (as empty-chain-fixture.js, with NU8 active) (#455).
const phrase = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const network = await defineNetwork({ identity: 'bonsai-binding', genesisHash: '03'.repeat(32),
  ...encodeNetworkParameters({ encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1,
    Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 1, Nu8: 5 }) });
const { definition, codec } = networkBinding(network);
const tip = 40;
const hashAt = height => new Uint8Array(32).fill(height === 0 ? 3 : 0x40 + height);
const text = (field, value) => bytesField(field, new TextEncoder().encode(value));
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const range = request => { assert.equal(request[0], 0x0a); const end = 2 + request[1]; return [request[3], request[end + 3]]; };
const light = () => createLightClient({ network, transport: {
  kind: 'custom-lightwallet', sourceId: 'bonsai-binding', protocolRevision: revision,
  async unary({ method, request }) {
    if (method === 'GetLightdInfo') return concat(text(1, 'fixture'), text(2, 'synthetic'), text(4, 'regtest'), scalar(5, 1),
      text(6, codec.consensusContext(definition.parametersFormat, definition.parameters.bytes, tip).branchId.toString(16).padStart(8, '0')),
      scalar(7, tip), text(18, 'v0.5.0'));
    if (method === 'GetLatestBlock') return tipBytes(tip, hashAt(tip));
    if (method === 'GetTreeState') {
      const height = request[0] === 8 ? request[1] : 0;
      return concat(text(1, 'regtest'), ...(height ? [scalar(2, height)] : []), text(3, hex(hashAt(height))), scalar(4, height + 1),
        text(5, '000000'), text(6, '000000'), text(7, '000000'));
    }
    if (method === 'GetAddressUtxos') return new Uint8Array();
    throw Error(`Unexpected fixture method: ${method}`);
  },
  async *stream({ method, request }) {
    if (method !== 'GetBlockRange') { assert.ok(['GetTaddressTransactions', 'GetSubtreeRoots'].includes(method), method); return; }
    const [start, end] = range(request);
    for (let h = start; h <= end; h++) yield blockBytes(h, hashAt(h), hashAt(h - 1), concat(scalar(5, 2), bytesField(8, new Uint8Array())));
  },
} });

test('bonsai.provision and the legacy bonsai.cancel confirmation reach Rust through the real facade', async t => {
  const wallet = await createWalletClient({ network, light: light(), recovery: { mode: 'offline' },
    confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: true },
    observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, storage: { kind: 'memory' } });
  t.after(() => wallet.close());
  const mnemonic = () => new TextEncoder().encode(phrase);
  const { account, signer } = await wallet.accounts.import({ mnemonic: mnemonic(), accountIndex: 0, birthday: 'fullScan' });
  await signer.dispose();
  assert.equal((await wallet.sync()).targetReached, true);
  const accountId = account.id;

  // B6: a restored phrase provisions its keys alone (no address), then stays unissued until discovery.
  assert.deepEqual(await wallet.bonsai.provision({ accountId, mnemonic: mnemonic() }), { provisioned: true });
  assert.deepEqual(await wallet.bonsai.provision({ accountId, mnemonic: mnemonic() }), { provisioned: false });
  await assert.rejects(wallet.addresses.bonsai({ accountId, mnemonic: mnemonic() }), { code: 'SYNC_REQUIRED' });
  await assert.rejects(wallet.bonsai.provision({ accountId, mnemonic: 'words' }), { code: 'INVALID_ARGUMENT' });

  // I12: a legacy payment UUID's cancel carries the caller's boolean to Rust (an unknown
  // payment cancels nothing); anything else is refused before native work.
  const paymentId = '00000000-0000-4000-8000-000000000001';
  for (const args of [{ paymentId }, { paymentId, confirmNoExternalSignature: false },
    { paymentId, confirmNoExternalSignature: true }]) {
    assert.deepEqual(await wallet.bonsai.cancel(args), { cancelled: false }, JSON.stringify(args));
  }
  await assert.rejects(wallet.bonsai.cancel({ paymentId, confirmNoExternalSignature: 'yes' }), { code: 'INVALID_ARGUMENT' });
  // No implicit discovery: plain sync and stored reads never ask for a receiver.
  assert.deepEqual(await wallet.bonsai.read({ accountId }), { balance: null, history: [] });
});
