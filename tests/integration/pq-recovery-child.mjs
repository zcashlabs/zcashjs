// One wallet process for tests/integration/pq-recovery.mjs (#459 B4). The parent SIGKILLs it
// at a commit point it announces with `KILLME <point>`; otherwise it reports `RESULT <json>`.
//   node pq-recovery-child.mjs '<json config>'
// config: { sdk, endpoint, identity, genesisHash, nu8, path, action, phrase, ...action args }
// HOOK (env) intercepts the light client's SendTransaction at the gRPC boundary (the SDK's
// Node light client is @grpc/grpc-js; this is the same module instance it loads):
//   block   - the broadcaster was called, nothing reaches the server; announce and hang
//   forward - the server receives the bytes and answers; announce and hang before the SDK sees it
//   count   - pass through and count (a reopened process reports its sends)
//   drop    - the broadcaster was called and failed in transport, nothing reaches the server;
//             the SDK records a finished (dispatched, outcome unknown) attempt (#455 I4)
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { Client } from '@grpc/grpc-js';

const config = JSON.parse(process.argv[2]);
const J = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? `<${x.length} bytes>` : x);
const say = (tag, value) => process.stdout.write(`${tag} ${J(value)}\n`);
const hang = () => new Promise(() => {});
let sends = 0;
// Each SendTransaction's raw transaction bytes (RawTransaction field 1), hashed as the SDK's
// exactBytesSha256, with the time: a parent can tell a resend of dispatched bytes from a first dispatch.
const sent = [];
const rawTx = buf => {
  if (buf[0] !== 0x0a) return buf;
  let len = 0, shift = 0, i = 1;
  for (;; i++) { len += (buf[i] & 0x7f) * 2 ** shift; shift += 7; if (!(buf[i] & 0x80)) break; }
  return buf.subarray(i + 1, i + 1 + len);
};
const hook = process.env.HOOK;
const unary = Client.prototype.makeUnaryRequest;
Client.prototype.makeUnaryRequest = function (method, serialize, deserialize, argument, metadata, options, callback) {
  if (!String(method).endsWith('/SendTransaction')) return unary.apply(this, arguments);
  sends++;
  const bytes = Buffer.isBuffer(argument) ? argument : Buffer.from(serialize(argument));
  sent.push({ exactBytesSha256: createHash('sha256').update(rawTx(bytes)).digest('hex'), at: new Date().toISOString() });
  if (hook === 'drop') {
    setImmediate(() => callback(Object.assign(new Error('dropped'), { code: 14, details: 'dropped by harness' })));
    return { cancel() {}, getPeer: () => '', on() { return this; } };
  }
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
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const signer = async () => wallet.accounts.restoreSigner({ accountId: (await account()).id, mnemonic: phrase() });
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
    // Ordinary (v6, policy-funded) restart parity (#455).
    case 'ordinary-export': { // I6: killed after an external-signing handoff was exported
      const a = await account();
      await syncAll(a.id);
      const proposal = await wallet.propose({ accountId: a.id, to: config.to, amount: BigInt(config.amount), idempotencyKey: config.key });
      const built = await wallet.build({ proposal });
      const exchange = await wallet.pczt.export({ pczt: built });
      say('KILLME', { point: 'ordinary-exported', operationId: proposal.operationId, artifactId: built.artifactId,
        exportSha256: sha(exchange.bytes) });
      await hang();
      break;
    }
    case 'ordinary-resume': { // I6: the reopened wallet continues the same handoff, offline
      const resumed = await wallet.operations.artifact({ operationId: config.operationId });
      const exchange = await wallet.pczt.export({ pczt: resumed });
      const s = await signer();
      let done;
      try {
        const signed = await wallet.sign({ pczt: resumed, signer: s });
        const proved = signed.proofsComplete ? signed : await wallet.prove({ pczt: signed });
        await wallet.finalize({ pczt: proved });
        done = { proofsComplete: proved.proofsComplete, authorizationComplete: proved.authorizationComplete };
      } finally { await s.dispose(); }
      say('RESULT', { artifactId: resumed.artifactId, exportSha256: sha(exchange.bytes), done, sends,
        state: summary(await wallet.operations.get({ operationId: config.operationId })) });
      break;
    }
    case 'ordinary-send': { // I4: send dispatches once; HOOK decides what the broadcaster saw
      const a = await account();
      await syncAll(a.id);
      const s = await signer();
      const out = await wallet.send({ accountId: a.id, to: config.to, amount: BigInt(config.amount), idempotencyKey: config.key, signer: s })
        .then(p => p.operationId, e => ({ code: e.code, operationId: e.operationId }));
      await s.dispose();
      const operationId = typeof out === 'string' ? out : out.operationId;
      say('RESULT', { out, operationId, sends, state: summary(await wallet.operations.get({ operationId })) });
      break;
    }
    case 'recover': { // I4: startup recovery under the configured policy, then a later pass
      const a = await account();
      const opened = { recovery: wallet.recovery, sends, sent: [...sent] };
      const later = await wallet.operations.recover();
      say('RESULT', { opened, later, sends, sent, operations: await inventory(a.id) });
      break;
    }
    case 'ordinary-stale': { // I5: a keyed, unbuilt proposal after the revision moved on
      const a = await account();
      await wallet.sync();
      const intent = { accountId: a.id, to: config.to, amount: BigInt(config.amount), idempotencyKey: config.key };
      const first = await wallet.propose(intent);
      const replay = await wallet.propose(intent);
      // Another write moves the wallet's revision on: a second, unrelated proposal.
      const other = await wallet.propose({ ...intent, amount: 1000n, idempotencyKey: `${config.key}-other` });
      await wallet.operations.abandon({ operationId: other.operationId });
      const stale = await wallet.propose(intent).then(p => ({ operationId: p.operationId }),
        e => ({ code: e.code, recovery: e.recovery, operationId: e.operationId }));
      const abandoned = await wallet.operations.abandon({ operationId: first.operationId }).then(st => st.phase, e => e.code);
      say('RESULT', { operationId: first.operationId, sameOnReplay: replay.operationId === first.operationId, stale, abandoned });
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
