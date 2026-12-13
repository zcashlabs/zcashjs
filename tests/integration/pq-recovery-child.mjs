// One wallet process for tests/integration/pq-recovery.mjs (#459 B4). The parent SIGKILLs it
// at a commit point it announces with `KILLME <point>`; otherwise it reports `RESULT <json>`.
//   node pq-recovery-child.mjs '<json config>'
// config: { sdk, endpoint, identity, genesisHash, nu8, path, action, phrase, ...action args }
// HOOK (env) intercepts the light client's SendTransaction at the gRPC boundary (the SDK's
// Node light client is @grpc/grpc-js; this is the same module instance it loads):
//   block   - the broadcaster was called, nothing reaches the server; announce and hang
//   forward - the server receives the bytes and answers; announce and hang before the SDK sees it
//   count   - pass through and count (a reopened process reports its sends)
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@grpc/grpc-js';

const config = JSON.parse(process.argv[2]);
const J = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? `<${x.length} bytes>` : x);
const say = (tag, value) => process.stdout.write(`${tag} ${J(value)}\n`);
const hang = () => new Promise(() => {});
let sends = 0;
const hook = process.env.HOOK;
const unary = Client.prototype.makeUnaryRequest;
Client.prototype.makeUnaryRequest = function (method, serialize, deserialize, argument, metadata, options, callback) {
  if (!String(method).endsWith('/SendTransaction')) return unary.apply(this, arguments);
  sends++;
  if (hook === 'block') {
    say('KILLME', { point: 'attempt-committed-before-dispatch', bytes: argument.length });
    return { cancel() {}, getPeer: () => '', on() { return this; } };
  }
  return unary.call(this, method, serialize, deserialize, argument, metadata, options, (error, value) => {
    if (hook === 'forward') {
      say('KILLME', { point: 'dispatched-before-result', grpcError: error?.code ?? null, reply: value ? value.length : null });
      return;
    }
    callback(error, value);
  });
};

// abort-after-commit: the caller's AbortController fires the instant the worker's reply carrying
// the committed attempt reaches the SDK's port, before the SDK handles it (so before any
// broadcaster call): the cancellation race of #459 B3.
const caller = new AbortController();
if (hook === 'abort-after-commit') {
  const { MessagePort } = await import('node:worker_threads');
  let proto = MessagePort.prototype, field;
  while (proto && !(field = Object.getOwnPropertyDescriptor(proto, 'onmessage'))) proto = Object.getPrototypeOf(proto);
  Object.defineProperty(proto, 'onmessage', { configurable: true, get: field.get, set(handler) {
    field.set.call(this, handler && (event => {
      const value = event.data?.outcome?.ok ? event.data.outcome.value : null;
      if (value && typeof value === 'object' && 'attemptId' in value && 'bytes' in value && !caller.signal.aborted) {
        say('ABORTING', { point: 'attempt-committed', completion: event.data.completion, attemptId: value.attemptId });
        caller.abort();
      }
      return handler(event);
    }));
  } });
}

const sdk = await import(config.sdk);
const network = await sdk.defineNetwork({ identity: config.identity, genesisHash: config.genesisHash,
  ...sdk.encodeNetworkParameters({ encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1,
    Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 1, Nu8: config.nu8 }) });
const confirmations = { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false };
const phrase = () => new TextEncoder().encode(config.phrase);
const wallet = await sdk.createWalletClient(config.endpoint, {
  network, confirmations, storage: { kind: 'node-filesystem', path: config.path },
  transportOptions: { timeoutMs: 30_000 },
  ...(config.recovery ? { recovery: config.recovery } : {}),
});
const account = async () => (await wallet.accounts.list())[0];
const summary = state => state && {
  operationId: state.operationId, phase: state.phase, missing: state.missing, pq: state.pq,
  steps: state.steps.map(s => ({ txid: s.txid, exactBytesSha256: s.exactBytesSha256,
    attempts: s.attempts.map(a => ({ outcome: a.outcome, diagnosticCode: a.diagnosticCode, completedAt: a.completedAt })),
    inclusion: s.inclusion, observation: s.observation?.state ?? null })),
};
const inventory = async accountId => {
  const page = await wallet.operations.list({ accountId });
  return Promise.all(page.items.map(async item => summary(await wallet.operations.get({ operationId: item.operationId }))));
};
const syncAll = async accountId => {
  const status = await wallet.sync(config.legacy ? {} : { bonsai: { accounts: [accountId], discovery: 'public' } });
  if (config.legacy) await wallet.bonsai.sync({ accountId });
  return status;
};

try {
  switch (config.action) {
    case 'init': {
      await wallet.sync();
      const { account: created, signer } = await wallet.accounts.create({ mnemonic: phrase() });
      await signer.dispose();
      const bonsai = await wallet.addresses.bonsai({ accountId: created.id, mnemonic: phrase(), pqOnly: true });
      const ironwood = await wallet.addresses.next({ accountId: created.id,
        request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } });
      say('RESULT', { accountId: created.id, bonsai: bonsai.address, ironwood: ironwood.address });
      break;
    }
    case 'discover': {
      const a = await account();
      const status = await syncAll(a.id);
      const balance = config.legacy ? await wallet.bonsai.read({ accountId: a.id })
        : await wallet.getBalance({ accountId: a.id, bonsai: true });
      say('RESULT', { coverage: status.bonsai ?? null, balance: config.legacy ? balance.balance : balance.bonsai });
      break;
    }
    case 'propose': { // 1. killed after the reservation commit
      const a = await account();
      await syncAll(a.id);
      const proposal = await wallet.propose({ accountId: a.id, to: config.to, amount: BigInt(config.amount),
        funding: 'bonsai', idempotencyKey: config.key });
      say('KILLME', { point: 'reservation-committed', operationId: proposal.operationId,
        reviewCommitment: proposal.reviewCommitment, proposalId: proposal.proposalId });
      await hang();
      break;
    }
    case 'inspect': { // offline: no sync, no network call by the SDK beyond its recovery policy
      const a = await account();
      const operations = await inventory(a.id);
      const proposals = {};
      for (const op of operations) {
        proposals[op.operationId] = await wallet.operations.proposal({ operationId: op.operationId })
          .then(p => ({ reviewCommitment: p.reviewCommitment, proposalId: p.proposalId }), e => e.code);
      }
      // The stored Bonsai balance: a reserved note is `locked` (a local read, no query).
      const balance = (await wallet.getBalance({ accountId: a.id, bonsai: true })).bonsai;
      if (config.settleMs) await delay(config.settleMs); // let startup recovery run
      const after = config.settleMs ? await inventory(a.id) : undefined;
      say('RESULT', { operations, proposals, balance, after, sends });
      break;
    }
    case 'sign': { // 2. killed after the signed-store commit
      await wallet.bonsai.sign({ paymentId: config.operationId, funding: [], mnemonic: phrase() });
      say('KILLME', { point: 'signed-committed', state: summary(await wallet.operations.get({ operationId: config.operationId })) });
      await hang();
      break;
    }
    case 'broadcast': { // 3./4. the fetch hook announces the kill point
      const a = await account();
      await syncAll(a.id);
      const out = await wallet.broadcast({ operationId: config.operationId, ...(hook === 'abort-after-commit' ? { signal: caller.signal } : {}) })
        .then(summary, e => `${e.code} ${e.detail ?? ''}`);
      const aborted = caller.signal.aborted;
      say('RESULT', { out, aborted, sends, state: summary(await wallet.operations.get({ operationId: config.operationId })) });
      break;
    }
    case 'propose-sign': {
      const a = await account();
      await syncAll(a.id);
      const proposal = await wallet.propose({ accountId: a.id, to: config.to, amount: BigInt(config.amount),
        funding: 'bonsai', idempotencyKey: config.key });
      await wallet.bonsai.sign({ paymentId: proposal.operationId, funding: [], mnemonic: phrase() });
      say('RESULT', { operationId: proposal.operationId,
        state: summary(await wallet.operations.get({ operationId: proposal.operationId })) });
      break;
    }
    case 'observe': { // sync and read: resolution by observation
      const a = await account();
      await syncAll(a.id);
      const handle = await wallet.operations.resume({ operationId: config.operationId });
      const done = await handle.wait({ confirmations: 1, timeoutMs: 60_000 }).then(d => d.transactions[0], e => `${e.code} ${e.detail ?? ''}`);
      say('RESULT', { done, sends, state: summary(await wallet.operations.get({ operationId: config.operationId })) });
      break;
    }
    case 'legacy-pay': { // a pre-#459 SDK: engine pending work the journal has never seen
      const a = await account();
      await wallet.sync();
      const discovered = await wallet.bonsai.sync({ accountId: a.id });
      const payment = await wallet.bonsai.propose({ accountId: a.id, to: config.to, amount: BigInt(config.amount) });
      const signed = await wallet.bonsai.sign({ paymentId: payment.paymentId, funding: payment.funding, mnemonic: phrase() });
      say('RESULT', { discovered: discovered.status, paymentId: payment.paymentId, status: signed.status });
      break;
    }
    case 'legacy-broadcast': {
      const a = await account();
      await syncAll(a.id);
      const out = await wallet.bonsai.broadcast({ paymentId: config.paymentId }).then(r => r, e => `${e.code} ${e.detail ?? ''}`);
      say('RESULT', { out, sends });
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
