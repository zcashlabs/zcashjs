// Device side of the #455 P4 physical-device qualification (see ./README.md). Each launch of
// the app asks the host runner (host.mjs, reached over `adb reverse`) which phase to run,
// runs it against the host's disposable loopback regtest stack, and posts one JSON result.
// The host kills and relaunches the app between phases; nothing here saves an operation ID:
// every reopened phase finds its work through operations.list/get alone.
// BIP39 test vectors only (public, disposable); never a real wallet's.
const PHRASES = {
  a: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  b: 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above',
  c: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
};
const IRONWOOD = { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' };
const TERMINAL = new Set(['confirmed', 'failed', 'cancelled', 'expired']);
const check = (ok, label) => { if (!ok) throw new Error(label); };
const hex = text => Uint8Array.from(text.match(/../g).map(byte => parseInt(byte, 16)));
const toJson = value => JSON.parse(JSON.stringify(value ?? null,
  (_, x) => typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? `<${x.length} bytes>` : x));
const summary = state => state && {
  operationId: state.operationId, phase: state.phase, missing: state.missing, pq: state.pq ?? null,
  steps: state.steps.map(s => ({ txid: s.txid, exactBytesSha256: s.exactBytesSha256,
    attempts: s.attempts.map(a => ({ outcome: a.outcome, diagnosticCode: a.diagnosticCode })),
    inclusion: s.inclusion, observation: s.observation?.state ?? null })),
};

/** The host's control endpoints (host.mjs): GET /phase, POST /mine, POST /result. */
export function control(base) {
  const call = async (path, body) => {
    const response = await fetch(`${base}${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(toJson(body)) });
    if (!response.ok) throw new Error(`control ${path}: HTTP ${response.status}`);
    return response.json();
  };
  return {
    phase: () => call('/phase'),
    mine: blocks => call('/mine', { blocks }),
    report: (tag, phase, value) => call('/result', { tag, phase, value }),
  };
}

/** Runs one phase. `log` shows progress on screen; the returned value is the phase result. */
export async function runPhase(zcash, directory, host, task, log) {
  const { phase, config } = task;
  const network = await zcash.defineNetwork({ identity: config.identity, genesisHash: config.genesisHash,
    ...zcash.encodeNetworkParameters(config.parameters) });
  const proving = zcash.nativeProving({ directory: `${directory}/zcash-params` });
  const path = role => `${directory}/zcash-qual-${config.runId}-${role}`;
  const open = (role, key = config.storageKey) => zcash.createWalletClient(config.endpoint, {
    network, proving, confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false },
    transportOptions: { timeoutMs: 30_000 },
    storage: { kind: 'native-filesystem', path: path(role), encryptionKey: hex(key) },
  });
  const phrase = role => new TextEncoder().encode(PHRASES[role]);
  const wallets = {};
  const wallet = async role => (wallets[role] ??= await open(role));
  const account = async role => (await (await wallet(role)).accounts.list())[0];
  const sync = async (role, bonsai) => {
    const w = await wallet(role);
    const status = await w.sync(bonsai ? { bonsai: { accounts: [(await account(role)).id], discovery: 'public' } } : {});
    check(status.targetReached === true, `${role} sync reached the tip`);
    return status;
  };
  // Confirmations count from the wallet's own scanned chain: mine one block, sync, wait.
  const untilConfirmed = async (payment, role) => {
    /** @type {any} */ let last;
    for (let i = 0; i < 10; i++) {
      await host.mine(1);
      await sync(role);
      const done = await payment.wait({ confirmations: 1, timeoutMs: 20_000 }).catch(e => { last = e; return null; });
      if (done) return done;
    }
    throw new Error(`not confirmed: ${last?.code ?? ''} ${last?.detail ?? ''} ${last?.message ?? ''}`);
  };
  // Work found from the journal alone (no saved IDs): this account's newest unfinished operation.
  const unfinished = async (role, pq) => {
    const w = await wallet(role);
    const page = await w.operations.list({ accountId: (await account(role)).id });
    const states = [];
    for (const item of page.items) states.push(await w.operations.get({ operationId: item.operationId }));
    const found = states.filter(s => !TERMINAL.has(s.phase) && Boolean(s.pq) === pq);
    check(found.length === 1, `exactly one unfinished ${pq ? 'PQ' : 'ordinary'} operation for ${role}: ${JSON.stringify(toJson(states.map(summary)))}`);
    return { state: found[0], listed: states.map(summary) };
  };
  const kill = async value => { await host.report('KILLME', phase, value); log('Waiting to be killed'); await new Promise(() => {}); };

  try {
    switch (phase) {
      case 'setup': { // three disposable wallets; addresses for the host's funding and later phases
        const out = {};
        for (const role of ['a', 'b', 'c']) {
          const w = await wallet(role);
          await w.sync();
          const { account: created, signer } = await w.accounts.create({ mnemonic: phrase(role) });
          await signer.dispose();
          out[role] = { accountId: created.id,
            ironwood: (await w.addresses.next({ accountId: created.id, request: IRONWOOD })).address,
            ...(role !== 'b' ? { bonsai: (await w.addresses.bonsai({ accountId: created.id, mnemonic: phrase(role), pqOnly: true })).address } : {}) };
        }
        return out;
      }
      case 'fund': { // A discovers the host's funding, then pays B's Ironwood with funding: 'bonsai'
        const a = await account('a');
        const discovered = await sync('a', true);
        check(discovered.bonsai[0].status === 'complete', `A discovery ${JSON.stringify(toJson(discovered.bonsai))}`);
        const payment = await (await wallet('a')).send({ accountId: a.id, to: config.bIronwood, amount: 1_000_000n,
          funding: 'bonsai', bonsaiSigner: { mnemonic: phrase('a') } });
        const done = await untilConfirmed(payment, 'a');
        await host.mine(4);
        await sync('b');
        const balance = await (await wallet('b')).getBalance({ accountId: (await account('b')).id });
        check(balance.amounts.ironwood.total === 1_000_000n, `B Ironwood ${balance.amounts.ironwood.total}`);
        return { txid: done.transactions[0].txid, bIronwood: balance.amounts.ironwood };
      }
      case 'pay': { // B: Ironwood -> C's Bonsai-only address, only with explicit consent
        const b = await account('b');
        const w = await wallet('b');
        await sync('b');
        const plain = await w.propose({ accountId: b.id, to: config.cBonsai, amount: 300_000n }).then(() => null, e => e);
        check(plain?.code === 'BONSAI_SEND_REQUIRED', `plain propose ${plain?.code}`);
        const consent = await w.propose({ accountId: b.id, to: config.cBonsai, amount: 300_000n, funding: 'ironwood' }).then(() => null, e => e);
        check(consent?.detail === 'RECIPIENT_CONSENT_REQUIRED', `consent ${consent?.code} ${consent?.detail}`);
        const proposal = await w.propose({ accountId: b.id, to: config.cBonsai, amount: 300_000n, funding: 'ironwood',
          allowBonsaiRecipient: true, idempotencyKey: `${config.runId}-b-to-c` });
        check(proposal.route === 'ironwood-bonsai' && proposal.transactionVersion === 7, `route ${proposal.route} v${proposal.transactionVersion}`);
        const signer = await w.accounts.restoreSigner({ accountId: b.id, mnemonic: phrase('b') });
        try {
          const done = await untilConfirmed(await w.send({ proposal, signer }), 'b');
          return { refused: [plain.code, consent.detail], route: proposal.route, txid: done.transactions[0].txid };
        } finally { await signer.dispose(); }
      }
      case 'discover': { // C finds the receipt only through explicit Bonsai discovery
        const c = await account('c');
        const w = await wallet('c');
        await sync('c');
        const before = (await w.getBalance({ accountId: c.id, bonsai: true })).bonsai;
        await host.mine(3);
        const status = await sync('c', true);
        check(status.bonsai[0].status === 'complete', `C discovery ${JSON.stringify(toJson(status.bonsai))}`);
        const after = (await w.getBalance({ accountId: c.id, bonsai: true })).bonsai;
        check(after.coverage === 'complete' && after.total === 300_000n, `C Bonsai ${JSON.stringify(toJson(after))}`);
        return { before, after };
      }
      case 'spend-sign': { // C proposes the spend back and signs; the host kills the app before broadcast
        const c = await account('c');
        const w = await wallet('c');
        await sync('c', true);
        const proposal = await w.propose({ accountId: c.id, to: config.bIronwood, amount: 'max', funding: 'bonsai',
          idempotencyKey: `${config.runId}-c-to-b` });
        check(proposal.route === 'bonsai-ironwood', `route ${proposal.route}`);
        await w.bonsai.sign({ paymentId: proposal.operationId, funding: [], mnemonic: phrase('c') });
        return kill({ point: 'signed-before-broadcast', state: summary(await w.operations.get({ operationId: proposal.operationId })) });
      }
      case 'spend-recover': { // relaunched: list -> get -> broadcast the stored bytes -> resume
        const w = await wallet('c');
        const { state, listed } = await unfinished('c', true);
        check(state.steps[0].attempts.length === 0, 'nothing was submitted before the kill');
        const signedTxid = state.steps[0].txid;
        await sync('c', true);
        const broadcast = await w.broadcast({ operationId: state.operationId }).then(v => v.phase, e => `${e.code} ${e.detail ?? ''}`);
        const done = await untilConfirmed(await w.operations.resume({ operationId: state.operationId }), 'c');
        check(done.transactions[0].txid === signedTxid, 'the same signed transaction, never a new one');
        return { listed, broadcast, txid: signedTxid, final: summary(await w.operations.get({ operationId: state.operationId })) };
      }
      case 'handoff-export': { // ordinary B -> A payment exported for external signing; killed after export
        const w = await wallet('b');
        if (typeof w.operations.artifact !== 'function') return { skipped: 'operations.artifact is not in this SDK build (#455 P3, fix/455-p3-restart-parity)' };
        const b = await account('b');
        await sync('b');
        const proposal = await w.propose({ accountId: b.id, to: config.aIronwood, amount: 100_000n, idempotencyKey: `${config.runId}-b-to-a` });
        const built = await w.build({ proposal });
        const exchange = await w.pczt.export({ pczt: built });
        return kill({ point: 'ordinary-exported', artifactId: built.artifactId, exportBytes: exchange.bytes.length });
      }
      case 'handoff-resume': { // relaunched: list -> get -> operations.artifact -> sign, prove, finalize, broadcast
        const w = await wallet('b');
        if (typeof w.operations.artifact !== 'function') return { skipped: 'operations.artifact is not in this SDK build (#455 P3, fix/455-p3-restart-parity)' };
        const { state, listed } = await unfinished('b', false);
        const resumed = await w.operations.artifact({ operationId: state.operationId });
        const exchange = await w.pczt.export({ pczt: resumed });
        const signer = await w.accounts.restoreSigner({ accountId: (await account('b')).id, mnemonic: phrase('b') });
        let proved;
        try {
          const signed = await w.sign({ pczt: resumed, signer });
          proved = signed.proofsComplete ? signed : await w.prove({ pczt: signed });
          await w.finalize({ pczt: proved });
        } finally { await signer.dispose(); }
        await sync('b');
        const broadcast = await w.broadcast({ operationId: state.operationId }).then(v => v.phase, e => `${e.code} ${e.detail ?? ''}`);
        const done = await untilConfirmed(await w.operations.resume({ operationId: state.operationId }), 'b');
        return { listed, artifactId: resumed.artifactId, exportBytes: exchange.bytes.length, broadcast,
          txid: done.transactions[0].txid, authorizationComplete: proved.authorizationComplete };
      }
      case 'reopen': { // encrypted storage: a wrong key is refused; the right one keeps everything
        const out = {};
        for (const role of ['a', 'b', 'c']) {
          const wrong = await open(role, config.storageKey.replace(/^../, x => x === 'ff' ? '00' : 'ff')).then(w => w.close().then(() => null), e => e.code);
          check(wrong === 'STORAGE_KEY_MISMATCH', `${role} wrong key: ${wrong}`);
          const w = await wallet(role);
          const accounts = await w.accounts.list();
          check(accounts.length === 1, `${role} account persisted`);
          const page = await w.operations.list({ accountId: accounts[0].id });
          out[role] = { wrongKey: wrong, operations: page.items.map(o => [o.phase, o.pq?.route ?? 'ordinary']),
            balance: toJson(await w.getBalance({ accountId: accounts[0].id, bonsai: true })) };
        }
        return out;
      }
      default: throw new Error(`unknown phase ${phase}`);
    }
  } finally {
    for (const w of Object.values(wallets)) await w.close().catch(() => {});
  }
}
