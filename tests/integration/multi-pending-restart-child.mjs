// One wallet process for tests/integration/multi-pending-restart.mjs (#455). Like
// pq-recovery-child.mjs it reports `RESULT <json>` or announces `KILLME <json>` and waits to be
// SIGKILLed; every broadcaster call is counted at the gRPC boundary (`sends`), with the sha256
// of the transaction bytes it carried (`sent`).
//   node multi-pending-restart-child.mjs '<json config>'
// config: { sdk, endpoint, identity, genesisHash, nu8, path, phrase, encryptionKey?, recovery?, action, ... }
// The reopening actions (inventory, recover, resolve, settle) take no operation IDs: they find
// the pending work through operations.list(), as an app that saved nothing would.
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { Client } from '@grpc/grpc-js';

const config = JSON.parse(process.argv[2]);
const J = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? `<${x.length} bytes>` : x);
const say = (tag, value) => process.stdout.write(`${tag} ${J(value)}\n`);
const hang = () => new Promise(() => {});
let sends = 0;
const sent = [];
/** The transaction bytes of an encoded RawTransaction request (field 1, length-delimited). */
function rawTransaction(request) {
  const b = Buffer.from(request);
  if (b[0] !== 0x0a) throw new Error('unexpected SendTransaction request');
  let len = 0, shift = 0, i = 1;
  for (; ; i++) { len += (b[i] & 0x7f) * 2 ** shift; shift += 7; if (!(b[i] & 0x80)) break; }
  return b.subarray(i + 1, i + 1 + len);
}
const unary = Client.prototype.makeUnaryRequest;
Client.prototype.makeUnaryRequest = function (method, serialize, deserialize, argument) {
  if (String(method).endsWith('/SendTransaction')) { sends++; sent.push(createHash('sha256').update(rawTransaction(serialize(argument))).digest('hex')); }
  return unary.apply(this, arguments);
};

const sdk = await import(config.sdk);
const network = await sdk.defineNetwork({ identity: config.identity, genesisHash: config.genesisHash,
  ...sdk.encodeNetworkParameters({ encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1,
    Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 1, Nu8: config.nu8 }) });
const confirmations = { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false };
const phrase = () => new TextEncoder().encode(config.phrase);
const storage = { kind: 'node-filesystem', path: config.path,
  ...(config.encryptionKey ? { encryptionKey: Uint8Array.from(Buffer.from(config.encryptionKey, 'hex')) } : {}) };
const wallet = await sdk.createWalletClient(config.endpoint, {
  network, confirmations, storage, transportOptions: { timeoutMs: 30_000 },
  ...(config.recovery ? { recovery: config.recovery } : {}),
});
const account = async () => (await wallet.accounts.list())[0];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const signer = async () => wallet.accounts.restoreSigner({ accountId: (await account()).id, mnemonic: phrase() });
const summary = state => state && {
  operationId: state.operationId, phase: state.phase, missing: state.missing, pq: state.pq ?? null,
  steps: state.steps.map(s => ({ txid: s.txid, exactBytesSha256: s.exactBytesSha256,
    attempts: s.attempts.map(a => ({ outcome: a.outcome, diagnosticCode: a.diagnosticCode })),
    inclusion: s.inclusion, observation: s.observation?.state ?? null, retry: s.retry })),
};
const inventory = async () => {
  const items = [];
  let cursor;
  do {
    const page = await wallet.operations.list({ accountId: (await account()).id, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return Promise.all(items.map(async item => summary(await wallet.operations.get({ operationId: item.operationId }))));
};
const syncAll = async () => wallet.sync({ bonsai: { accounts: [(await account()).id], discovery: 'public' } });
const open = s => s.phase !== 'complete' && s.phase !== 'abandoned';

/** Identifies a pending operation from its stored state alone (no saved ID). */
async function classify(s) {
  const step = s.steps[0];
  if (s.pq) {
    if (s.pq.funding !== 'bonsai') return 'pq-other';
    return step.txid ? (step.attempts.length ? 'bonsai-dispatched' : 'bonsai-signed') : 'bonsai-reserved';
  }
  if (step.txid && step.attempts.some(a => a.outcome === 'acknowledged')) return 'ordinary-dispatched';
  const artifact = await wallet.operations.artifact({ operationId: s.operationId }).then(() => true, e => e.code);
  if (artifact === true) return 'ordinary-exported';
  if (artifact === 'ROLE_PRECONDITION' && !step.txid) return 'ordinary-unbuilt';
  return `ordinary-unknown:${artifact}`;
}
const balances = async () => {
  const a = await account();
  const b = await wallet.getBalance({ accountId: a.id, bonsai: true });
  const history = await wallet.getHistory({ accountId: a.id, bonsai: true });
  return {
    ironwood: b.amounts?.ironwood, total: b.amounts?.total, bonsai: b.bonsai,
    history: history.items.map(h => ({ txid: h.txid, balanceDelta: h.balanceDelta, fee: h.fee, minedHeight: h.minedHeight })),
    sentPq: history.bonsai?.sent.map(e => ({ operationId: e.operationId, txid: e.txid, phase: e.phase, totalFee: e.totalFee })) ?? [],
  };
};

try {
  switch (config.action) {
    case 'init': {
      await wallet.sync();
      const { account: created, signer: s } = await wallet.accounts.create({ mnemonic: phrase() });
      await s.dispose();
      const bonsai = await wallet.addresses.bonsai({ accountId: created.id, mnemonic: phrase(), pqOnly: true });
      const ironwood = await wallet.addresses.next({ accountId: created.id,
        request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } });
      say('RESULT', { accountId: created.id, bonsai: bonsai.address, ironwood: ironwood.address });
      break;
    }
    case 'pay-bonsai': { // a complete Bonsai payment (funds the Ironwood pool for the ordinary phases)
      const a = await account();
      await syncAll();
      const ids = [];
      for (const [i, amount] of config.amounts.entries()) {
        const p = await wallet.propose({ accountId: a.id, to: config.to, amount: BigInt(amount), funding: 'bonsai',
          idempotencyKey: `${config.key}-${i}` });
        await wallet.bonsai.sign({ paymentId: p.operationId, funding: [], mnemonic: phrase() });
        await wallet.broadcast({ operationId: p.operationId });
        ids.push(p.operationId);
      }
      say('RESULT', { ids, sends });
      break;
    }
    case 'setup': { // five concurrent pending operations in different phases, then SIGKILL
      const a = await account();
      await syncAll();
      const facts = {};
      // Ordinary, dispatched: the server accepted it; awaiting mining.
      {
        const s = await signer();
        const p = await wallet.send({ accountId: a.id, to: config.to, amount: 200_000n, idempotencyKey: `${config.key}-od`, signer: s });
        await s.dispose();
        facts.ordinaryDispatched = summary(await wallet.operations.get({ operationId: p.operationId }));
      }
      // Ordinary, built and exported for an external signer.
      {
        const proposal = await wallet.propose({ accountId: a.id, to: config.to, amount: 210_000n, idempotencyKey: `${config.key}-ox` });
        const built = await wallet.build({ proposal });
        const exchange = await wallet.pczt.export({ pczt: built });
        facts.ordinaryExported = { operationId: proposal.operationId, artifactId: built.artifactId, exportSha256: sha(exchange.bytes) };
      }
      // Bonsai, reserved and unsigned.
      {
        const p = await wallet.propose({ accountId: a.id, to: config.to, amount: 220_000n, funding: 'bonsai', idempotencyKey: `${config.key}-br` });
        facts.bonsaiReserved = { operationId: p.operationId, reviewCommitment: p.reviewCommitment, proposalId: p.proposalId };
      }
      // Bonsai, signed and never broadcast.
      {
        const p = await wallet.propose({ accountId: a.id, to: config.to, amount: 230_000n, funding: 'bonsai', idempotencyKey: `${config.key}-bs` });
        await wallet.bonsai.sign({ paymentId: p.operationId, funding: [], mnemonic: phrase() });
        facts.bonsaiSigned = summary(await wallet.operations.get({ operationId: p.operationId }));
      }
      // Ordinary, an unbuilt proposal (its inputs locked).
      {
        const p = await wallet.propose({ accountId: a.id, to: config.to, amount: 240_000n, idempotencyKey: `${config.key}-ou` });
        facts.ordinaryUnbuilt = { operationId: p.operationId };
      }
      facts.balance = await balances();
      say('KILLME', { point: 'five-pending', facts, sends, sent });
      await hang();
      break;
    }
    case 'inventory': { // offline or under a recovery policy at open: list and classify, change nothing
      const opened = { recovery: wallet.recovery, sends };
      if (config.settleMs) await delay(config.settleMs);
      const later = config.recoverAgain ? await wallet.operations.recover() : null;
      const operations = await inventory();
      const classified = [];
      for (const s of operations.filter(open)) classified.push({ kind: await classify(s), state: s });
      const proposals = {};
      for (const c of classified.filter(c => c.kind === 'bonsai-reserved')) {
        const p = await wallet.operations.proposal({ operationId: c.state.operationId });
        proposals[c.state.operationId] = { reviewCommitment: p.reviewCommitment, proposalId: p.proposalId };
      }
      say('RESULT', { opened, later, classified, proposals, sends, sent, balance: await balances() });
      break;
    }
    case 'resolve': { // resolve every pending operation from what the wallet stores
      await syncAll();
      const done = [];
      for (const s of (await inventory()).filter(open)) {
        const kind = await classify(s);
        const before = sends;
        const entry = { kind, operationId: s.operationId, before: s };
        switch (kind) {
          case 'ordinary-dispatched': break; // nothing to do: wait for mining
          case 'ordinary-exported': {
            const resumed = await wallet.operations.artifact({ operationId: s.operationId });
            entry.artifactId = resumed.artifactId;
            entry.exportSha256 = sha((await wallet.pczt.export({ pczt: resumed })).bytes);
            const sg = await signer();
            try {
              const signed = await wallet.sign({ pczt: resumed, signer: sg });
              const proved = signed.proofsComplete ? signed : await wallet.prove({ pczt: signed });
              await wallet.finalize({ pczt: proved });
            } finally { await sg.dispose(); }
            await wallet.broadcast({ operationId: s.operationId });
            break;
          }
          case 'bonsai-reserved': {
            const p = await wallet.operations.proposal({ operationId: s.operationId });
            entry.reviewCommitment = p.reviewCommitment;
            await wallet.bonsai.sign({ paymentId: s.operationId, funding: [], mnemonic: phrase() });
            await wallet.broadcast({ operationId: s.operationId });
            break;
          }
          case 'bonsai-signed': await wallet.broadcast({ operationId: s.operationId }); break;
          case 'ordinary-unbuilt': entry.abandoned = (await wallet.operations.abandon({ operationId: s.operationId })).phase; break;
          default: throw new Error(`unexpected pending operation ${kind} ${J(s)}`);
        }
        entry.sends = sends - before;
        entry.after = summary(await wallet.operations.get({ operationId: s.operationId }));
        done.push(entry);
      }
      say('RESULT', { done, sends, sent });
      break;
    }
    case 'settle': { // after mining: wait for every remaining operation, then read balances
      const beforeSync = await inventory();
      await syncAll();
      const waited = [];
      const reopened = (await inventory()).filter(open);
      for (const s of reopened) {
        const handle = await wallet.operations.resume({ operationId: s.operationId });
        waited.push(await handle.wait({ confirmations: 1, timeoutMs: 60_000 })
          .then(d => ({ operationId: s.operationId, txid: d.transactions[0].txid }), e => ({ operationId: s.operationId, error: e.code })));
      }
      say('RESULT', { beforeSync, reopened, waited, operations: await inventory(), balance: await balances(), sends });
      break;
    }
    default: throw new Error(`unknown action ${config.action}`);
  }
} catch (e) {
  say('ERROR', { code: e.code, detail: e.detail, message: e.message, stack: e.stack });
} finally {
  await wallet.close().catch(() => {});
}
process.exit(0);
