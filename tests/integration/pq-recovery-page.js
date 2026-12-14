// Runs in the page (see pq-recovery-browser.mjs, #459 B4): one step of a persistent PQ
// payment in a browser-opfs wallet. The WASM wallet reaches the regtest light server with its
// own gRPC-Web transport; the test server relays each call to ztreamerd's gRPC unchanged.
// The harness kills the browser (SIGKILL) at the point a step announces with `kill`.
const J = v => JSON.parse(JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? `<${x.length} bytes>` : x));
const hang = () => new Promise(() => {});
const report = (tag, value) => { window.pqResult = { tag, value: J(value) }; };

export async function run(config) {
  // abort-after-commit: the caller aborts the instant the worker's reply carrying the committed
  // attempt reaches the SDK, before the SDK handles it (#459 B3's cancellation race).
  const caller = new AbortController();
  if (config.hook === 'abort-after-commit') {
    for (const type of [MessagePort, Worker]) {
      const field = Object.getOwnPropertyDescriptor(type.prototype, 'onmessage');
      Object.defineProperty(type.prototype, 'onmessage', { configurable: true, get: field.get, set(handler) {
        field.set.call(this, handler && (event => {
          const value = event.data?.outcome?.ok ? event.data.outcome.value : null;
          if (value && typeof value === 'object' && 'attemptId' in value && 'bytes' in value && !caller.signal.aborted) caller.abort();
          return handler(event);
        }));
      } });
    }
  }
  const sdk = await import('/dist/src/index.js');
  let sends = 0;
  // The SDK's own gRPC-Web transport, fetching through the test server's relay. The hook
  // stands between the SDK and the network for SendTransaction only.
  const fetchHook = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith('/SendTransaction')) return fetch(input, init);
    sends++;
    if (config.hook === 'block') { report('KILLME', { point: 'attempt-committed-before-dispatch' }); return hang(); }
    const response = await fetch(input, init);
    if (config.hook === 'forward') {
      const body = await response.text();
      report('KILLME', { point: 'dispatched-before-result', status: response.status, grpcWebBody: body.length });
      return hang();
    }
    return response;
  };
  const network = await sdk.defineNetwork({ identity: config.identity, genesisHash: config.genesisHash,
    ...sdk.encodeNetworkParameters(config.parameters) });
  const phrase = () => new TextEncoder().encode(config.phrase);
  // Encrypted mode: the same 32-byte key opens the wallet on every reopen.
  const key = hex => hex && Uint8Array.from(hex.match(/../g), b => parseInt(b, 16));
  const storage = { kind: 'browser-opfs', name: config.storage, ...(config.encryptionKey ? { encryptionKey: key(config.encryptionKey) } : {}) };
  if (config.action === 'refused') { // an opening with this key (or none) must be refused
    const opened = await sdk.createWalletClient(location.origin, { network, storage })
      .then(async w => { await w.close(); return 'opened'; }, e => e.code ?? String(e));
    const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle(config.storage);
    const header = new Uint8Array(await (await (await directory.getFileHandle('wallet.db')).getFile()).slice(0, 8).arrayBuffer());
    return report('RESULT', { opened, header: new TextDecoder().decode(header) });
  }
  const wallet = await sdk.createWalletClient(location.origin, {
    network, storage,
    transportOptions: { timeoutMs: 30_000, fetch: fetchHook },
    confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false },
    ...(config.recovery ? { recovery: config.recovery } : {}),
  });
  const account = async () => (await wallet.accounts.list())[0];
  const summary = state => state && {
    operationId: state.operationId, phase: state.phase, missing: state.missing, pq: state.pq,
    steps: state.steps.map(s => ({ txid: s.txid, exactBytesSha256: s.exactBytesSha256,
      attempts: s.attempts.map(a => ({ outcome: a.outcome, diagnosticCode: a.diagnosticCode })),
      inclusion: s.inclusion, observation: s.observation?.state ?? null })),
  };
  const sync = id => wallet.sync({ bonsai: { accounts: [id], discovery: 'public' } });
  try {
    switch (config.action) {
      case 'init': {
        await wallet.sync();
        const { account: created, signer } = await wallet.accounts.create({ mnemonic: phrase() });
        await signer.dispose();
        const bonsai = await wallet.addresses.bonsai({ accountId: created.id, mnemonic: phrase(), pqOnly: true });
        const ironwood = await wallet.addresses.next({ accountId: created.id,
          request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } });
        return report('RESULT', { accountId: created.id, bonsai: bonsai.address, ironwood: ironwood.address });
      }
      case 'discover': {
        const a = await account();
        const status = await sync(a.id);
        return report('RESULT', { coverage: status.bonsai, balance: (await wallet.getBalance({ accountId: a.id, bonsai: true })).bonsai });
      }
      case 'propose': {
        const a = await account();
        await sync(a.id);
        const proposal = await wallet.propose({ accountId: a.id, to: config.to, amount: BigInt(config.amount),
          funding: 'bonsai', idempotencyKey: config.key });
        return report('KILLME', { point: 'reservation-committed', operationId: proposal.operationId,
          reviewCommitment: proposal.reviewCommitment, proposalId: proposal.proposalId });
      }
      case 'propose-sign': {
        const a = await account();
        await sync(a.id);
        const proposal = await wallet.propose({ accountId: a.id, to: config.to, amount: BigInt(config.amount),
          funding: 'bonsai', idempotencyKey: config.key });
        await wallet.bonsai.sign({ paymentId: proposal.operationId, funding: [], mnemonic: phrase() });
        return report('RESULT', { operationId: proposal.operationId, state: summary(await wallet.operations.get({ operationId: proposal.operationId })) });
      }
      case 'sign': {
        await wallet.bonsai.sign({ paymentId: config.operationId, funding: [], mnemonic: phrase() });
        return report('KILLME', { point: 'signed-committed', state: summary(await wallet.operations.get({ operationId: config.operationId })) });
      }
      case 'inspect': { // reopen without syncing
        const a = await account();
        const page = await wallet.operations.list({ accountId: a.id });
        const operations = [];
        for (const item of page.items) operations.push(summary(await wallet.operations.get({ operationId: item.operationId })));
        const proposals = {};
        for (const op of operations) {
          proposals[op.operationId] = await wallet.operations.proposal({ operationId: op.operationId })
            .then(p => ({ reviewCommitment: p.reviewCommitment, proposalId: p.proposalId }), e => e.code);
        }
        const balance = (await wallet.getBalance({ accountId: a.id, bonsai: true })).bonsai;
        if (config.settleMs) await new Promise(r => setTimeout(r, config.settleMs));
        let resigned;
        if (config.resign) { // signing again never replaces the stored signature
          resigned = await wallet.bonsai.sign({ paymentId: config.resign, funding: [], mnemonic: phrase() })
            .then(() => 'answered-from-store', e => e.code);
        }
        const after = [];
        for (const op of operations) after.push(summary(await wallet.operations.get({ operationId: op.operationId })));
        return report('RESULT', { operations, proposals, balance, after, resigned, sends });
      }
      case 'broadcast': {
        const a = await account();
        await sync(a.id);
        const out = await wallet.broadcast({ operationId: config.operationId,
          ...(config.hook === 'abort-after-commit' ? { signal: caller.signal } : {}) }).then(summary, e => `${e.code} ${e.detail ?? ''}`);
        return report('RESULT', { out, aborted: caller.signal.aborted, sends, state: summary(await wallet.operations.get({ operationId: config.operationId })) });
      }
      case 'observe': {
        const a = await account();
        await sync(a.id);
        const handle = await wallet.operations.resume({ operationId: config.operationId });
        const done = await handle.wait({ confirmations: 1, timeoutMs: 60_000 }).then(d => d.transactions[0], e => `${e.code} ${e.detail ?? ''}`);
        return report('RESULT', { done, sends, state: summary(await wallet.operations.get({ operationId: config.operationId })) });
      }
      default: throw new Error(`unknown action ${config.action}`);
    }
  } finally {
    // An announced kill point is held open until the harness kills the browser.
    if (window.pqResult?.tag !== 'KILLME') await wallet.close().catch(() => {});
    else await hang();
  }
}

export function start() {
  const config = JSON.parse(new URLSearchParams(location.search).get('config'));
  run(config).catch(e => report('ERROR', { code: e.code, detail: e.detail, message: String(e.message ?? e), stack: e.stack }));
}
