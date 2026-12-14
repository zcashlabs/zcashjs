// Opt-in local regtest: Ironwood-only account -> Bonsai -> spend back to Ironwood through the
// PUBLIC SDK operations (#459): propose/send with explicit funding, sync({ bonsai }),
// getBalance({ bonsai: true }), operations.list and recovery, with a reopen in the middle.
// Never point it at a public network; only disposable regtest funds are used.
//
// Stack (all loopback): a local zakurad (NU8 regtest) and the ztreamerd indexer image run
// through Docker over `ssh ... localhost docker` (the only permitted Docker route). zakurad
// never pays coinbase to a PQ receiver, so the first funds reach the SDK as upstream's own
// acceptance test does it: a mature legacy coinbase spent to a PQ receiver by
// `nu8-pq-signer fund`. From there every step is the SDK's:
//   A (funder):   Bonsai receipt -> spends it to its own Ironwood (funding: 'bonsai')
//                 -> ordinary v6 payment to B's Ironwood address.
//   B (Ironwood-only, persistent): pays C's Bonsai-only address (funding: 'ironwood',
//                 memory signer), with the wallet closed and reopened between propose and send.
//   C (Bonsai receiver, persistent): discovers the receipt with sync({ bonsai }), reopens,
//                 and spends it back to B's Ironwood address (funding: 'bonsai').
//
// ZAKURAD=/path/zakurad PQ_SIGNER=/path/nu8-pq-signer [ZTREAMER_IMAGE=ghcr.io/...@sha256:...]
//   node tests/integration/pq-roundtrip.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { inspect, promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { accountIndex, createLightClient, createWalletClient, defineNetwork, encodeNetworkParameters, resolveBirthday,
  viewing } from '@zcashlabs/zcash.js';

const exec = promisify(execFile);
const ZAKURAD = process.env.ZAKURAD, SIGNER = process.env.PQ_SIGNER;
assert.ok(ZAKURAD && SIGNER, 'Set ZAKURAD and PQ_SIGNER (see tests/integration/README.md)');
const IMAGE = process.env.ZTREAMER_IMAGE
  ?? 'ghcr.io/zcashlabs/ztreamer@sha256:8dcd7d4517e664bc3333a3fa05a88bede06682987f2e39c65bf13f120e322711';
const DOCKER = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o',
  `UserKnownHostsFile=${process.env.SSH_KNOWN_HOSTS ?? '/home/jack/nu8-ssh-known'}`, 'localhost', 'docker'];
const MINER = 'tmLPctKo9j49rtCSKpwEBpLBeykiTGomGQs'; // P2PKH of secret key 1, as upstream's regtest test
const NU8 = 120;
const id = `pq-sdk-${Date.now().toString(36)}`;
const dir = resolve(process.env.EVIDENCE_DIR ?? '.cache/pq-roundtrip', id);
mkdirSync(dir, { recursive: true });
// BIP39 test vectors: public, disposable.
const PHRASES = {
  a: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  b: 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above',
  c: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
};
const phrase = key => new TextEncoder().encode(PHRASES[key]);
const J = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? `<${x.length} bytes>` : x);
const steps = [];
async function step(label, run) {
  try {
    const result = await run();
    steps.push({ label, outcome: 'PASS', result });
    console.log(`PASS ${label} ${J(result).slice(0, 600)}`);
    return result;
  } catch (e) {
    steps.push({ label, outcome: 'FAIL', code: e.code, detail: e.detail, message: e.message });
    console.log(`FAIL ${label}: ${e.code ?? ''} ${e.detail ?? ''} ${e.message}`);
    console.log(inspect(e, { depth: 6 }));
    throw e;
  }
}
const port = () => new Promise(r => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const [rpcPort, p2pPort, gPort, mPort] = [await port(), await port(), await port(), await port()];
writeFileSync(`${dir}/zakurad.toml`, `[network]
p2p_stack = "legacy"
network = "Regtest"
listen_addr = "127.0.0.1:${p2pPort}"
[network.testnet_parameters]
lockbox_disbursements = [{ address = "t26YoyZ1iPgiMEWL4zGUm74eVWfhyDMXzY2", amount = 0 }]
[network.testnet_parameters.activation_heights]
"NU5" = 1
"NU6" = 1
"NU6.1" = 1
"NU6.2" = 1
"NU6.3" = 1
"NU7" = 1
"NU8" = ${NU8}
[rpc]
listen_addr = "127.0.0.1:${rpcPort}"
enable_cookie_auth = true
cookie_dir = "${dir}/cookie"
[state]
cache_dir = "${dir}/chain"
[mining]
miner_address = "${MINER}"
`);
const nodeLog = openSync(`${dir}/zakurad.log`, 'w');
const node = spawn(ZAKURAD, ['--config', `${dir}/zakurad.toml`, 'start'], { stdio: ['ignore', nodeLog, nodeLog] });
let cookie;
const rpc = async (method, params = []) => {
  const r = await fetch(`http://127.0.0.1:${rpcPort}`, {
    method: 'POST', signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(cookie).toString('base64')}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const d = await r.json();
  if (d.error) throw Object.assign(new Error(`${method}: ${J(d.error)}`), { code: 'RPC' });
  return d.result;
};
const container = `pqsdk-${id}`;
const open = new Set();
let light;
try {
  for (let i = 0; ; i++) {
    try { cookie = readFileSync(`${dir}/cookie/.cookie`, 'utf8').trim(); await rpc('getblockhash', [0]); break; }
    catch (e) { if (i > 240) throw e; await delay(500); }
  }
  async function tipSync() {
    const t = (await rpc('getblockchaininfo')).blocks;
    for (let i = 0; i < 120; i++) { if (light && (await light.getTip()).height >= t) return; await delay(500); }
    if (light) throw new Error('indexer did not reach tip');
  }
  const mine = async n => { await rpc('generate', [n]); await tipSync(); };
  await rpc('generate', [NU8 + 5]); // legacy coinbase to MINER, mature from 125 blocks on
  await exec(DOCKER[0], [...DOCKER.slice(1), 'run', '-d', '--name', container, '--label', 'zcashjs=pq-roundtrip',
    '--network', 'host', '--read-only', '--user', '1000:1000', '--tmpfs', '/var/lib/ztreamer:rw,size=2g,uid=1000',
    '--tmpfs', '/tmp', '-v', `${dir}/cookie/.cookie:/run/zakura/cookie:ro`, IMAGE,
    '--remote-rpc', `http://127.0.0.1:${rpcPort}`, '--remote-rpc-cookie', '/run/zakura/cookie',
    '--grpc-listen', `127.0.0.1:${gPort}`, '--metrics-listen', `127.0.0.1:${mPort}`,
    '--index-dir', '/var/lib/ztreamer/index', '--index-map-size', '1073741824']);
  const network = await defineNetwork({ identity: id, genesisHash: await rpc('getblockhash', [0]),
    ...encodeNetworkParameters({ encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1,
      Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 1, Nu8: NU8 }) });
  for (let i = 0; ; i++) {
    try { light = await createLightClient(`http://127.0.0.1:${gPort}`, { network }); await light.getTip(); break; }
    catch (e) { if (i > 120) throw e; await delay(500); }
  }
  await tipSync();
  const confirmations = { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false };
  const options = storage => ({ network, storage, confirmations, transportOptions: { timeoutMs: 30_000 } });
  const persistent = name => ({ kind: 'node-filesystem', path: `${dir}/wallet-${name}` });
  const openWallet = async storage => {
    const w = await createWalletClient(`http://127.0.0.1:${gPort}`, options(storage)); open.add(w); return w;
  };
  const close = async w => { open.delete(w); await w.close(); };
  const sync = async (w, bonsai) => {
    await tipSync();
    const r = await w.sync(bonsai ? { bonsai: { accounts: bonsai, discovery: 'public' } } : {});
    assert.equal(r.targetReached, true);
    return r;
  };
  // Confirmations count from the wallet's own scanned chain, so the wallet syncs each block.
  async function untilConfirmed(payment, w) {
    let last;
    for (let i = 0; i < 10; i++) {
      await mine(1);
      await sync(w);
      const done = await payment.wait({ confirmations: 1, signal: AbortSignal.timeout(20_000) })
        .catch(e => { last = e; return null; });
      if (done) return done;
    }
    const snapshot = await payment.snapshot?.().catch(e => `snapshot ${e.code}`);
    const mempool = await rpc('getrawmempool', []).catch(() => null);
    throw new Error(`payment was not confirmed: ${last?.code ?? ''} ${last?.detail ?? ''} ${last?.message ?? ''}; `
      + `state ${J(snapshot)}; mempool ${J(mempool)}`);
  }

  // Funder A: one Bonsai receipt through upstream's fund tool.
  let walletA = await openWallet(persistent('a'));
  await sync(walletA);
  const { account: a, signer: signerA } = await walletA.accounts.create({ mnemonic: phrase('a') });
  await walletA.accounts.attachSigner({ accountId: a.id, signer: signerA });
  const aBonsai = await walletA.addresses.bonsai({ accountId: a.id, mnemonic: phrase('a'), pqOnly: true });
  const aIronwood = await walletA.addresses.next({ accountId: a.id,
    request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } });
  await step('fund A\'s Bonsai receiver (legacy coinbase -> PQ output, official crates)', async () => {
    const tip = (await rpc('getblockchaininfo')).blocks;
    const fee = (await rpc('getstandardfee', []))?.standard_fee ?? 5000;
    const u = (await rpc('getaddressutxos', [{ addresses: [MINER] }]))
      .filter(x => x.height > 0 && x.height + 100 <= tip).sort((x, y) => x.height - y.height)[0];
    writeFileSync(`${dir}/coinbase.hex`, await rpc('getrawtransaction', [u.txid, 0]));
    const { stderr } = await exec(SIGNER, ['fund', '1', String(NU8), String(tip + 1), String(fee), `${dir}/coinbase.hex`,
      String(u.outputIndex), String(u.height), aBonsai.address, '6000000', `${dir}/fund.hex`]);
    const txid = await rpc('sendrawtransaction', [readFileSync(`${dir}/fund.hex`, 'utf8').trim()]);
    await mine(2);
    const status = await sync(walletA, [a.id]);
    assert.equal(status.bonsai[0].status, 'complete', J(status.bonsai));
    return { txid, signer: stderr.trim(), bonsai: status.bonsai[0] };
  });
  // B: an Ironwood-only account, funded from A's Bonsai coins (funding: 'bonsai').
  let walletB = await openWallet(persistent('b'));
  await sync(walletB);
  const { account: b, signer: signerB } = await walletB.accounts.create({ mnemonic: phrase('b') });
  await walletB.accounts.attachSigner({ accountId: b.id, signer: signerB });
  const bIronwood = await walletB.addresses.next({ accountId: b.id,
    request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } });
  await step('A -> B: Bonsai -> Ironwood with funding: \'bonsai\' and a phrase signer', async () => {
    const payment = await walletA.send({ accountId: a.id, to: bIronwood.address, amount: 1_000_000n, funding: 'bonsai',
      bonsaiSigner: { mnemonic: phrase('a') } });
    const done = await untilConfirmed(payment, walletA);
    for (let i = 0; i < 4; i++) await mine(1);
    await sync(walletB);
    const balance = await walletB.getBalance({ accountId: b.id });
    assert.equal(balance.amounts.ironwood.total, 1_000_000n);
    assert.equal(balance.amounts.transparent.regular.total, 0n);
    return { txid: done.transactions[0].txid, ironwood: balance.amounts.ironwood };
  });

  // C: the Bonsai-only recipient.
  let walletC = await openWallet(persistent('c'));
  await sync(walletC);
  const { account: c, signer: signerC } = await walletC.accounts.create({ mnemonic: phrase('c') });
  await signerC.dispose();
  const cBonsai = await walletC.addresses.bonsai({ accountId: c.id, mnemonic: phrase('c'), pqOnly: true });

  let proposal;
  await step('B: an ordinary propose to C\'s Bonsai-only address is refused; nothing is inferred', async () => {
    await sync(walletB);
    const e = await walletB.propose({ accountId: b.id, to: cBonsai.address, amount: 300_000n }).then(() => null, x => x);
    assert.equal(e?.code, 'BONSAI_SEND_REQUIRED', `${e?.code}`);
    const consent = await walletB.propose({ accountId: b.id, to: cBonsai.address, amount: 300_000n, funding: 'ironwood' })
      .then(() => null, x => x);
    assert.equal(consent?.detail, 'RECIPIENT_CONSENT_REQUIRED', `${consent?.code} ${consent?.detail}`);
    return [e.code, consent.detail];
  });
  await step('B: propose Ironwood -> Bonsai (funding: \'ironwood\', allowBonsaiRecipient), then close', async () => {
    proposal = await walletB.propose({ accountId: b.id, to: cBonsai.address, amount: 300_000n, funding: 'ironwood',
      allowBonsaiRecipient: true, idempotencyKey: `${id}-b-to-c` });
    assert.equal(proposal.route, 'ironwood-bonsai');
    assert.equal(proposal.transactionVersion, 7);
    assert.deepEqual(proposal.recipient, { address: cBonsai.address, receiver: 'bonsai', visibility: 'transparent' });
    await signerB.dispose();
    await close(walletB);
    return { operationId: proposal.operationId, fee: proposal.totalFee, change: proposal.change };
  });
  let toC;
  await step('B: reopen, find the operation in the journal, rebuild it with operations.proposal, sign in Rust and send', async () => {
    walletB = await openWallet(persistent('b'));
    const listed = await walletB.operations.list({ accountId: b.id });
    const found = listed.items.find(item => item.operationId === proposal.operationId);
    assert.ok(found?.pq, 'the PQ operation is in the shared journal after reopen');
    assert.equal(found.pq.route, 'ironwood-bonsai');
    await sync(walletB);
    // The reviewed proposal comes back from the journal alone: no key, no app-saved copy.
    const again = await walletB.operations.proposal({ operationId: found.operationId });
    assert.equal(again.reviewCommitment, proposal.reviewCommitment);
    assert.equal(again.proposalId, proposal.proposalId);
    // The idempotency key still answers the same operation, never a new one.
    const keyed = await walletB.propose({ accountId: b.id, to: cBonsai.address, amount: 300_000n, funding: 'ironwood',
      allowBonsaiRecipient: true, idempotencyKey: `${id}-b-to-c` });
    assert.equal(keyed.operationId, proposal.operationId);
    const signer = await walletB.accounts.restoreSigner({ accountId: b.id, mnemonic: phrase('b') });
    try {
      const payment = await walletB.send({ proposal: again, signer });
      const done = await untilConfirmed(payment, walletB);
      toC = done.transactions[0].txid;
      const tx = await rpc('getrawtransaction', [toC, 1]);
      assert.equal(tx.version, 7);
      return { txid: toC, version: tx.version, phase: (await payment.snapshot()).phase };
    } finally { await signer.dispose(); }
  });
  await step('C: discovers the receipt with sync({ bonsai }); balance coverage; reopen', async () => {
    const before = await walletC.getBalance({ accountId: c.id, bonsai: true });
    for (let i = 0; i < 3; i++) await mine(1);
    const status = await sync(walletC, [c.id]);
    assert.equal(status.bonsai[0].status, 'complete', J(status.bonsai));
    assert.equal(status.bonsai[0].balance.total, 300_000n);
    await close(walletC);
    walletC = await openWallet(persistent('c'));
    const after = await walletC.getBalance({ accountId: c.id, bonsai: true });
    assert.equal(after.bonsai.coverage, 'complete');
    assert.equal(after.bonsai.total, 300_000n);
    return { before: before.bonsai, after: after.bonsai };
  });
  // C's spend back runs through the interruptions a persistent Node wallet can see: closed
  // before signing, closed after signing, and a broadcast cut off by the caller.
  // (A broadcaster that drops replies would need a custom client; the SDK verifies such a
  // client's chain with getTreeState(0), which ztreamerd does not serve.)
  let back, backOp;
  await step('C: propose the spend back, close before signing; reopen finds it unsigned and rebuilds it', async () => {
    await sync(walletC, [c.id]);
    const proposal = await walletC.propose({ accountId: c.id, to: bIronwood.address, amount: 'max', funding: 'bonsai',
      idempotencyKey: `${id}-c-to-b` });
    assert.equal(proposal.route, 'bonsai-ironwood');
    backOp = proposal.operationId;
    await close(walletC);
    walletC = await openWallet(persistent('c'));
    const state = await walletC.operations.get({ operationId: backOp });
    assert.equal(state.phase, 'proposed', JSON.stringify(state.phase));
    const again = await walletC.operations.proposal({ operationId: backOp });
    assert.equal(again.reviewCommitment, proposal.reviewCommitment);
    return { operationId: backOp, phase: state.phase, missing: state.missing, pq: state.pq };
  });
  await step('C: sign only (no broadcast), close; reopen keeps the signed bytes and never re-signs', async () => {
    await walletC.bonsai.sign({ paymentId: backOp, funding: [], mnemonic: phrase('c') });
    const signed = await walletC.operations.get({ operationId: backOp });
    back = signed.steps[0].txid;
    assert.ok(back, `signed operation names its txid: ${J(signed)}`);
    await close(walletC);
    walletC = await openWallet(persistent('c'));
    const reopened = await walletC.operations.get({ operationId: backOp });
    assert.equal(reopened.steps[0].txid, back);
    assert.equal(reopened.steps[0].attempts.length, 0, 'nothing was submitted');
    // Signing again never replaces the stored signature: refused, or answered from the store.
    const e = await walletC.bonsai.sign({ paymentId: backOp, funding: [], mnemonic: phrase('c') }).then(() => null, x => x);
    const after = await walletC.operations.get({ operationId: backOp });
    assert.ok(e === null || e.code === 'ALREADY_SIGNED', `${e?.code} ${e?.detail ?? ''}`);
    assert.equal(after.steps[0].txid, back);
    assert.equal(after.steps[0].exactBytesSha256, reopened.steps[0].exactBytesSha256, 'the same signed bytes');
    return { txid: back, phase: reopened.phase, signAgain: e ? e.code : 'answered from the store' };
  });
  await step('C: a broadcast cut off by the caller; reopen and resume submit the same bytes, once mined', async () => {
    await sync(walletC, [c.id]);
    const cut = new AbortController();
    const timer = setTimeout(() => cut.abort(), 150);
    const first = await walletC.broadcast({ operationId: backOp, signal: cut.signal })
      .then(v => v.phase, x => `${x.code} ${x.detail ?? ''}`);
    clearTimeout(timer);
    const afterCut = await walletC.operations.get({ operationId: backOp });
    const attempts = afterCut.steps[0].attempts.map(a => a.outcome);
    const mempool = await rpc('getrawmempool', []);
    await close(walletC);
    walletC = await openWallet(persistent('c'));
    const recovered = await walletC.operations.get({ operationId: backOp });
    // The SDK never re-submits on its own: the caller submits again, the same stored bytes.
    await sync(walletC, [c.id]);
    const again = await walletC.broadcast({ operationId: backOp }).then(v => v.phase, x => `${x.code} ${x.detail ?? ''}`);
    const handle = await walletC.operations.resume({ operationId: backOp });
    const done = await untilConfirmed(handle, walletC);
    assert.equal(done.transactions[0].txid, back, 'the same transaction, never a new one');
    const tx = await rpc('getrawtransaction', [back, 1]);
    assert.equal(tx.version, 7);
    const final = await walletC.operations.get({ operationId: backOp });
    return { first, attemptsAfterCut: attempts, inMempoolAfterCut: mempool.includes(back),
      attemptsAfterReopen: recovered.steps[0].attempts.map(a => a.outcome), again,
      finalAttempts: final.steps[0].attempts.map(a => a.outcome), confirmations: tx.confirmations };
  });
  await step('B receives the spend back; C\'s Bonsai coverage, balance and history after the round trip', async () => {
    for (let i = 0; i < 4; i++) await mine(1);
    await sync(walletB);
    const history = await walletB.getHistory({ accountId: b.id });
    assert.ok(history.items.some(item => item.txid === back && item.minedHeight !== null));
    const c2 = await sync(walletC, [c.id]);
    const balance = await walletC.getBalance({ accountId: c.id, bonsai: true });
    const merged = await walletC.getHistory({ accountId: c.id, bonsai: true });
    const ops = await walletC.operations.list({ accountId: c.id });
    return { txid: back, bonsaiAfter: c2.bonsai[0], balance: balance.bonsai, bonsaiHistory: merged.bonsai,
      operations: ops.items.map(o => [o.operationId, o.phase, o.pq?.route]) };
  });
  // #455 P2: C's phrase restored from its birthday in a new wallet D, a rewind past D's own
  // receipt and spend, and accounts discovery cannot serve.
  let walletD, d, dBonsai;
  await step('D: restore C\'s paid phrase from its birthday; provision, discover its history, then issue', async () => {
    walletD = await openWallet(persistent('d'));
    await sync(walletD);
    const birthday = await resolveBirthday({ light, firstScanHeight: c.birthdayHeight });
    const restored = await walletD.accounts.import({ mnemonic: phrase('c'), accountIndex: accountIndex(0), birthday });
    d = restored.account;
    await restored.signer.dispose();
    await sync(walletD);
    // Discovery asks for keys first; only the public provisioning step derives them.
    let status = await sync(walletD, [d.id]);
    assert.equal(status.bonsai[0].status, 'provision-required', J(status.bonsai));
    const provisioned = [];
    let early;
    for (let i = 0; status.bonsai[0].status === 'provision-required'; i++) {
      assert.ok(i < 8, 'provisioning converges');
      provisioned.push((await walletD.bonsai.provision({ accountId: d.id, mnemonic: phrase('c') })).provisioned);
      // A restored phrase may have used Bonsai keys: no address before discovery completes.
      early ??= await walletD.addresses.bonsai({ accountId: d.id, mnemonic: phrase('c') }).then(() => null, e => e.code);
      status = await sync(walletD, [d.id]);
    }
    assert.equal(provisioned[0], true, 'the first provisioning stored the requested keys');
    assert.equal(early, 'SYNC_REQUIRED');
    assert.equal(status.bonsai[0].status, 'complete', J(status.bonsai));
    const read = await walletD.bonsai.read({ accountId: d.id });
    const receipt = read.history.find(r => r.value === 300_000n);
    assert.ok(receipt && receipt.spentBy !== null, `C's receipt and its spend back are found: ${J(read.history)}`);
    // The pinned engine issues key zero again once discovery shows it used: reported as reuse.
    dBonsai = await walletD.addresses.bonsai({ accountId: d.id, mnemonic: phrase('c'), pqOnly: true });
    assert.equal(dBonsai.address, cBonsai.address);
    assert.equal(dBonsai.reused, true, 'a used key is handed out only with the linkability warning');
    return { early, provisioned, history: read.history, address: dBonsai };
  });
  // 1,000,000 zat: well above a single Bonsai input's fee (at least 250,000 on the pinned engine).
  await step('A -> D (restored), then D spends it back with funding: \'bonsai\'', async () => {
    await sync(walletA, [a.id]);
    const toD = (await untilConfirmed(await walletA.send({ accountId: a.id, to: dBonsai.address, amount: 1_000_000n,
      funding: 'bonsai', allowBonsaiRecipient: true, bonsaiSigner: { mnemonic: phrase('a') } }), walletA)).transactions[0].txid;
    for (let i = 0; i < 3; i++) await mine(1);
    const found = await sync(walletD, [d.id]);
    assert.equal(found.bonsai[0].status, 'complete', J(found.bonsai));
    assert.equal(found.bonsai[0].balance.total, 1_000_000n);
    const payment = await walletD.send({ accountId: d.id, to: bIronwood.address, amount: 'max', funding: 'bonsai',
      bonsaiSigner: { mnemonic: phrase('c') } });
    const spent = (await untilConfirmed(payment, walletD)).transactions[0].txid;
    for (let i = 0; i < 2; i++) await mine(1);
    const after = await sync(walletD, [d.id]);
    assert.equal(after.bonsai[0].balance.total, 0n, J(after.bonsai));
    return { toD, spent, bonsai: after.bonsai[0] };
  });
  await step('D: rewind below its receipt and spend; stale facts disappear; the rescan restores them', async () => {
    const before = await walletD.bonsai.read({ accountId: d.id });
    const receipt = before.history.find(r => r.value === 1_000_000n);
    assert.ok(receipt?.spentBy, J(before.history));
    await walletD.rewind({ height: receipt.minedHeight - 1 });
    const read = await walletD.bonsai.read({ accountId: d.id });
    assert.deepEqual(read, { balance: null, history: [] }, J(read));
    const balance = await walletD.getBalance({ accountId: d.id, bonsai: true });
    assert.equal(balance.bonsai.coverage, 'incomplete');
    const history = await walletD.getHistory({ accountId: d.id, bonsai: true });
    assert.equal(history.bonsai.coverage, 'incomplete');
    const status = await sync(walletD, [d.id]);
    assert.equal(status.bonsai[0].status, 'complete', J(status.bonsai));
    const again = await walletD.bonsai.read({ accountId: d.id });
    assert.deepEqual(again.history, before.history);
    return { rewoundTo: receipt.minedHeight - 1, read, coverage: balance.bonsai.coverage, rescanned: status.bonsai[0] };
  });
  await step('D: discovery refuses an unknown and a viewing-key account; the wallet stays usable', async () => {
    const unknown = await walletD.bonsai.sync({ accountId: '00000000-0000-4000-8000-000000000000' })
      .then(() => null, e => e.code);
    assert.equal(unknown, 'ACCOUNT_NOT_FOUND');
    // A distinct viewing key: account one of C's phrase, from its own signer in a scratch wallet.
    let ufvk;
    const scratch = await openWallet({ kind: 'memory' });
    try {
      const one = await scratch.accounts.import({ mnemonic: phrase('c'), accountIndex: accountIndex(1), birthday: 'fullScan' });
      try {
        const descriptor = await one.signer.getAccount({ network, selector: { kind: 'derived', accountIndex: accountIndex(1) } });
        try {
          ufvk = await viewing.export({ account: descriptor, format: 'ufvk', acknowledge: 'discloses-viewing-authority' });
        } finally { await descriptor.viewing.dispose(); }
      } finally { await one.signer.dispose(); }
    } finally { await close(scratch); }
    const birthday = await resolveBirthday({ light, firstScanHeight: (await light.getTip()).height });
    const view = await walletD.accounts.import({ viewingKey: ufvk, birthday, viewOnly: true });
    const refused = [];
    for (const run of [() => walletD.bonsai.sync({ accountId: view.id }), () => walletD.bonsai.read({ accountId: view.id }),
      () => walletD.getBalance({ accountId: view.id, bonsai: true })]) {
      refused.push(await run().then(() => null, e => e.code));
    }
    assert.deepEqual(refused, ['SIGNER_CAPABILITY_MISMATCH', 'SIGNER_CAPABILITY_MISMATCH', 'SIGNER_CAPABILITY_MISMATCH']);
    const status = await sync(walletD, [d.id]);
    assert.equal(status.bonsai[0].status, 'complete');
    const balance = await walletD.getBalance({ accountId: d.id, bonsai: true });
    assert.equal(balance.bonsai.coverage, 'complete');
    await close(walletD);
    return { unknown, refused, coverage: balance.bonsai.coverage };
  });

  // Ordinary v6 after PQ: run last and recorded on their own (they are not part of the round trip).
  await step('A: Bonsai -> own Ironwood (\'max\')', async () => {
    await sync(walletA, [a.id]);
    const payment = await walletA.send({ accountId: a.id, to: aIronwood.address, amount: 'max', funding: 'bonsai',
      bonsaiSigner: { mnemonic: phrase('a') } });
    const done = await untilConfirmed(payment, walletA);
    for (let i = 0; i < 4; i++) await mine(1);
    await sync(walletA);
    const balance = await walletA.getBalance({ accountId: a.id, bonsai: true });
    assert.ok(balance.amounts.ironwood.spendable > 0n, J(balance));
    return { txid: done.transactions[0].txid, ironwood: balance.amounts.ironwood, bonsai: balance.bonsai };
  });

  await step('A -> B ordinary Ironwood payment after PQ (no funding: v6, untouched)', async () => {
    // Regression check (#459): before b5e9cab this proof trapped in WASM (rust_oom in pasta
    // multiexp -> DOMAIN_INVALID) while PQ proving held a second Ironwood proving key. It also
    // runs after a reopen with a restored signer.
    await signerA.dispose();
    await close(walletA);
    walletA = await openWallet(persistent('a'));
    const restored = await walletA.accounts.restoreSigner({ accountId: a.id, mnemonic: phrase('a') });
    await walletA.accounts.attachSigner({ accountId: a.id, signer: restored });
    await sync(walletA);
    const proposal = await walletA.propose({ accountId: a.id, to: bIronwood.address, amount: 100_000n });
    assert.notEqual(proposal.kind, 'pq', 'no funding: an ordinary proposal');
    const payment = await walletA.send({ proposal });
    const done = await untilConfirmed(payment, walletA);
    for (let i = 0; i < 4; i++) await mine(1);
    return { txid: done.transactions[0].txid };
  });

} catch (e) {
  if (!steps.some(s => s.message === e.message)) {
    steps.push({ label: 'harness', outcome: 'FAIL', message: e.stack });
    console.log('HARNESS FAIL', e.stack);
  }
} finally {
  for (const w of open) await w.close().catch(() => {});
  await exec(DOCKER[0], [...DOCKER.slice(1), 'logs', container]).then(r => writeFileSync(`${dir}/ztreamerd.log`, r.stdout + r.stderr)).catch(() => {});
  await exec(DOCKER[0], [...DOCKER.slice(1), 'rm', '-f', container]).catch(e => console.log('container rm failed', e.message));
  node.kill('SIGINT');
  await Promise.race([new Promise(r => node.once('exit', r)), delay(15_000)]);
  if (node.exitCode === null) node.kill('SIGKILL');
  closeSync(nodeLog);
  if (!process.env.KEEP_CHAIN) rmSync(`${dir}/chain`, { recursive: true, force: true });
  writeFileSync(`${dir}/results.json`, J({ id, image: IMAGE, steps }) + '\n');
  console.log(`Evidence: ${dir}/results.json`);
  process.exit(steps.length && steps.every(s => s.outcome === 'PASS') ? 0 : 1);
}
