// #482 recheck: keyed retries through the public SDK for payments retained from either
// mainnet predecessor, after the wallet reopens under the scheduled preset (NU8 at 3,685,000).
// - `held`: an unsigned PCZT built at H-2 for H-1. A keyed `send` with a custom signer must
//   fail STALE_PROPOSAL before invoking the signer at all (no getCapabilities, getAccount or
//   authorize), add no artifact and dispatch nothing.
// - `crossing`: NU7 bytes signed at H-1 for H. A keyed `propose` returns the original review
//   (its NU7 branch at H, validated against the exact predecessor the wallet recorded for that
//   operation), and a keyed `send` never signs or dispatches it.
// Fixtures come from the ignored Rust generator `generate_mainnet_keyed_upgrade_fixtures`
// (bindings/tests/migrations/nu7-to-nu8-mainnet.rs), written to KEYED_FIXTURE_DIR. The light
// transport is synthetic and refuses every call; nothing reaches a network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLightClient, createWalletClient, defineNetwork, isZcashError } from '@zcashlabs/zcash.js';
import { revision } from '../clients/light-chain-reads-fixtures.js';

const fixtures = process.env.KEYED_FIXTURE_DIR;
const H = 3_685_000, NU7 = 0x77190ad9, NU8 = 0x42e13092;
const CASES = ['v2', 'unscheduled'].flatMap(stored => ['v2tables', 'v1']
  .flatMap(tables => ['held', 'crossing'].map(key => `${stored}-${tables}-${key}`)));
// The keyed policy of the Rust fixture (`keyed`): the native intent covers it exactly.
const transactionPolicy = {
  spendPools: ['sapling'], transparent: 'disallow', changePool: 'sapling', feeRule: 'zip317-standard',
  confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false },
  expiry: { kind: 'offset', blocks: 40 }, lockExpiryBlocks: 20, shieldingThreshold: 10000n,
  freshness: { mode: 'require-synced', maxLagBlocks: 0 },
};

function countingSigner() {
  const calls = [];
  const refuse = name => async () => { calls.push(name); throw Error(`signer ${name} must not be invoked`); };
  return { calls, signer: { getCapabilities: refuse('getCapabilities'), getAccount: refuse('getAccount'), authorize: refuse('authorize') } };
}

async function open(t, name) {
  const facts = JSON.parse(await readFile(join(fixtures, `${name}.json`), 'utf8'));
  const path = await mkdtemp(join(tmpdir(), 'zcash-keyed-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await cp(join(fixtures, name), path, { recursive: true });
  await chmod(join(path, 'wallet.db'), 0o600);
  const network = await defineNetwork('mainnet');
  const transport = [];
  const light = await createLightClient({ network, transport: {
    kind: 'custom-lightwallet', sourceId: 'refusing', protocolRevision: revision,
    async unary({ method }) { transport.push(method); throw Error(`no network: ${method}`); },
    async *stream({ method }) { transport.push(method); throw Error(`no network: ${method}`); },
  } });
  const wallet = await createWalletClient({ network, light, recovery: { mode: 'offline' }, transactionPolicy,
    confirmations: transactionPolicy.confirmations,
    observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, storage: { kind: 'node-filesystem', path } });
  t.after(() => wallet.close());
  const intent = { accountId: facts.accountId, to: facts.to, amount: BigInt(facts.amount), idempotencyKey: facts.idempotencyKey };
  return { facts, wallet, intent, transport };
}

for (const name of CASES) {
  test(`keyed retry of ${name} keeps its review and never reaches a signer`, { skip: !fixtures && 'KEYED_FIXTURE_DIR unset' }, async t => {
    const { facts, wallet, intent, transport } = await open(t, name);
    const plan = facts.plan, id = plan.operationId;
    const crossing = facts.idempotencyKey === 'crossing';
    assert.equal(plan.targetHeight, crossing ? H : H - 1);
    assert.equal(plan.branchId, NU7);
    const before = await wallet.operations.get({ operationId: id });

    const proposal = await wallet.propose(intent);
    assert.equal(proposal.operationId, id);
    assert.equal(proposal.proposalId, plan.proposalId);
    assert.equal(proposal.reviewCommitment, plan.reviewCommitment);
    assert.equal(proposal.context.targetHeight, plan.targetHeight);
    assert.equal(proposal.context.branchId, NU7, 'the reviewed branch, not the current schedule\'s');

    for (const args of [intent, { proposal }]) {
      const { calls, signer } = countingSigner();
      const error = await wallet.send({ ...args, signer }).then(() => null, e => e);
      assert.ok(isZcashError(error), String(error));
      assert.notEqual(error.code, 'PROTOCOL_MISMATCH');
      t.diagnostic(`${'proposal' in args ? 'proposal' : 'intent'} send: ${error.code}`);
      if (!crossing) {
        assert.equal(error.code, 'STALE_PROPOSAL');
        assert.equal(error.operationId, id);
      }
      assert.deepEqual(calls, [], 'no signer invocation');
    }
    const after = await wallet.operations.get({ operationId: id });
    assert.equal(after.phase, before.phase);
    assert.deepEqual(after.steps.map(s => [s.txid, s.exactBytesSha256, s.attempts.length]),
      before.steps.map(s => [s.txid, s.exactBytesSha256, s.attempts.length]), 'nothing signed, built or attempted');
    if (crossing) assert.deepEqual(after.steps.map(s => s.txid), facts.signed.map(s => s[0]));
    assert.ok(!transport.includes('SendTransaction'), transport.join());

    // A different intent under the same key still conflicts.
    await assert.rejects(wallet.propose({ ...intent, amount: BigInt(facts.amount) + 1n }), { code: 'IDEMPOTENCY_CONFLICT' });
    assert.notEqual(NU8, NU7);
  });
}
