// #455 first-release finding 1 and #482: a dormant wallet stored under an earlier built-in
// preset (testnet /2; mainnet /2 or 2.0.0's /3 with NU8 unscheduled) whose unresolved payment
// settles before NU8 activation reopens under the current preset and completes a supported
// sync, through the production light-client handshake and scan path, against a
// post-activation endpoint; the payment then retires after lapse with nothing dispatched.
// The wallets come from the ignored Rust generators `generate_dormant_upgrade_fixtures`
// (bindings/tests/migrations/nu7-to-nu8-preset-rebind.rs) and
// `generate_mainnet_dormant_upgrade_fixtures` (nu7-to-nu8-mainnet.rs), written to
// DORMANT_FIXTURE_DIR.
// The endpoint is in-process and synthetic: empty blocks after the wallet's tip, linked to it
// and carrying its note commitment trees.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
import { chmod, cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLightClient, createWalletClient, defineNetwork } from '@zcashlabs/zcash.js';
import { blockBytes, tipBytes, bytesField, scalar, concat, revision, hex, display } from '../clients/light-chain-reads-fixtures.js';
import { networkBinding } from '../../dist/src/network.js';
import { grpcStatusError } from '../../dist/src/clients/grpc-status.js';

const fixtures = process.env.DORMANT_FIXTURE_DIR;
const NETWORKS = {
  testnet: { chain: 'test', activation: 4_726_000, dormantTip: 4_700_000 },
  mainnet: { chain: 'main', activation: 3_685_000, dormantTip: 3_655_000 },
};
const text = (field, value) => bytesField(field, new TextEncoder().encode(value));
const bytes = h => Uint8Array.from(h.match(/../g), b => parseInt(b, 16));

// Minimal protobuf reads of the two request shapes: BlockID { height = 1 } and
// BlockRange { start = 1: BlockID, end = 2: BlockID }.
function fields(buf) {
  const out = new Map();
  let i = 0;
  const varint = () => { let n = 0n, s = 0n; for (;;) { const b = buf[i++]; n |= BigInt(b & 127) << s; s += 7n; if (b < 128) return n; } };
  while (i < buf.length) {
    const key = Number(varint());
    if ((key & 7) === 0) out.set(key >> 3, Number(varint()));
    else if ((key & 7) === 2) { const n = Number(varint()); out.set(key >> 3, buf.subarray(i, i + n)); i += n; }
    else throw Error(`fixture: wire type ${key & 7}`);
  }
  return out;
}
const height = request => fields(request).get(1) ?? 0;

function endpoint(id, network, tip, calls) {
  const { definition, codec } = networkBinding(network);
  const { chain, activation } = NETWORKS[id];
  const TIP = activation + 100; // Past activation, and past every fixture's expiry + 1000.
  const genesis = bytes(network.genesisHash).reverse();
  const base = tip.height;
  const hashAt = h => {
    if (h === 0) return genesis;
    if (h === base) return bytes(tip.hash);
    const b = new Uint8Array(32).fill(0x5a);
    new DataView(b.buffer).setUint32(0, h, true);
    return b;
  };
  const meta = bytes(tip.chainMetadata);
  const tree = h => concat(text(1, chain), scalar(2, h), text(3, display(hashAt(h))), scalar(4, tip.time),
    text(5, tip.saplingTree), text(6, tip.orchardTree), text(7, tip.ironwoodTree));
  return createLightClient({ network, transport: {
    kind: 'custom-lightwallet', sourceId: 'dormant-upgrade', protocolRevision: revision,
    async unary({ method, request }) {
      calls.push(method);
      if (method === 'GetLightdInfo') return concat(text(1, 'fixture'), text(2, 'synthetic'), text(4, chain),
        scalar(5, definition.parameters.heights[1]),
        text(6, codec.consensusContext(definition.parametersFormat, definition.parameters.bytes, TIP).branchId.toString(16).padStart(8, '0')),
        scalar(7, TIP), text(18, 'v0.5.0'));
      if (method === 'GetLatestBlock') return tipBytes(TIP, hashAt(TIP));
      if (method === 'GetTreeState') {
        const h = height(request);
        assert.ok(h >= base && h <= TIP, `tree state at ${h}`);
        return tree(h);
      }
      if (method === 'GetAddressUtxos') return new Uint8Array();
      // The wallet's synthetic funding transaction (and the unmined payment) are unknown
      // here, as lightwalletd reports them: gRPC NOT_FOUND.
      if (method === 'GetTransaction') throw grpcStatusError(5);
      throw Error(`Unexpected fixture method: ${method}`);
    },
    async *stream({ method, request }) {
      calls.push(method);
      if (method !== 'GetBlockRange') { assert.ok(['GetTaddressTransactions', 'GetSubtreeRoots'].includes(method), method); return; }
      const range = fields(request);
      const [start, end] = [height(range.get(1)), height(range.get(2))];
      for (let h = start; h <= end; h++) {
        assert.ok(h === 1 || h > base, `block ${h}`);
        yield blockBytes(h, hashAt(h), hashAt(h - 1), concat(scalar(5, tip.time), bytesField(8, meta)));
      }
    },
  } });
}

const CASES = [
  ...['finalized', 'finalized-v1', 'unsigned', 'unsigned-v1'].map(name => ['testnet', name, 'testnet /2']),
  ['mainnet', 'mainnet-unscheduled-finalized', 'mainnet 2.0.0 (/3, NU8 unscheduled)'],
  ['mainnet', 'mainnet-unscheduled-unsigned-v1', 'mainnet 2.0.0 (/3, NU8 unscheduled), v1 tables,'],
  ['mainnet', 'mainnet-v2-finalized-v1', 'mainnet /2, v1 tables,'],
  ['mainnet', 'mainnet-v2-unsigned', 'mainnet /2'],
];

for (const [id, name, stored] of CASES) {
  test(`dormant ${stored} ${name} payment reopens under the scheduled preset, syncs past activation and retires`, { skip: !fixtures && 'DORMANT_FIXTURE_DIR unset' }, async t => {
    const network = await defineNetwork(id);
    const { activation, dormantTip } = NETWORKS[id];
    const TIP = activation + 100;
    const facts = JSON.parse(await readFile(join(fixtures, `${name}.json`), 'utf8'));
    const path = await mkdtemp(join(tmpdir(), 'zcash-dormant-'));
    t.after(() => rm(path, { recursive: true, force: true }));
    await cp(join(fixtures, name), path, { recursive: true });
    await chmod(join(path, 'wallet.db'), 0o600); // The native owner refuses world access.
    assert.ok(facts.tip.height === dormantTip && facts.expiry + 1000 < activation, JSON.stringify(facts));
    assert.equal(facts.network ?? 'testnet', id);
    const calls = [];
    const wallet = await createWalletClient({ network, light: endpoint(id, network, facts.tip, calls), recovery: { mode: 'offline' },
      confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false },
      observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, storage: { kind: 'node-filesystem', path } });
    try {
      const id = facts.operationId;
      const digest = state => state.steps.map(s => [s.txid, s.exactBytesSha256]);
      const signed = facts.transactions.map(t => [t.txid, t.exactBytesSha256]);
      let state = await wallet.operations.get({ operationId: id });
      assert.equal(state.operationId, id);
      assert.notEqual(state.phase, 'abandoned');
      if (signed.length) assert.deepEqual(digest(state), signed);
      // The stale local tip cannot retire it.
      await assert.rejects(wallet.operations.abandon({ operationId: id, confirmNoExternalSignature: true }));

      const status = await wallet.sync({ signal: AbortSignal.timeout(600000) });
      assert.equal(status.targetReached, true, inspect(status));
      assert.equal(status.scan.fullyScannedHeight, TIP);
      assert.ok(calls.includes('GetLightdInfo') && calls.includes('GetBlockRange'), calls.join());
      assert.ok((await wallet.accounts.list()).some(a => a.id === facts.accountId));

      state = await wallet.operations.get({ operationId: id });
      assert.equal(state.operationId, id);
      if (signed.length) assert.deepEqual(digest(state), signed);
      state = await wallet.operations.abandon({ operationId: id });
      assert.equal(state.phase, 'abandoned');
      state = await wallet.operations.get({ operationId: id });
      assert.equal(state.phase, 'abandoned');
      if (signed.length) {
        assert.deepEqual(digest(state), signed, 'signed bytes kept');
        assert.equal(state.steps[0].attempts.length, 1, 'attempt history kept');
      }
      assert.ok(!calls.includes('SendTransaction'), 'no obsolete dispatch');
    } finally { await wallet.close(); }
  });
}
