// Opt-in local regtest: #481 sender-discovery freshness before the first PQ dispatch, at runtime.
// Real native wallet engine, persistent Node storage with reopen, real native broadcast admission
// and a real ztreamerd index. Nothing in the SDK is mocked. The only test device is a loopback
// HTTP/2 proxy between the wallet and ztreamerd. It forwards gRPC unchanged and can:
//   - mine a block before forwarding each admission index read (GetAddressUtxos), so the tip moves
//     after every discovery pass ("repeated movement"),
//   - forward SendTransaction and then reset the stream instead of replying ("lost reply"),
//   - reset SendTransaction without forwarding it ("drop").
// Timing is deterministic: blocks are mined only by explicit test steps or by that hook, and
// each mine waits until ztreamerd serves the new tip.
//
// Both Bonsai-funded routes (bonsai-ironwood and bonsai-bonsai) are checked for:
//   1. stable tip: one dispatch, no sender refresh (discovery tip unchanged);
//   2. one-block advance between signing and broadcast: one refresh, then one dispatch;
//   3. repeated movement: SYNC_REQUIRED with the operation retained, zero attempts, locks intact;
//   4. signerless persistent reopen, stale: refused without consent and without discovery, then
//      with fresh consent one refresh and one dispatch of the identical txid and SHA-256;
//   5. lost broadcast reply: one unknown attempt, never resubmitted inline.
// Plus once: a prior (dropped) attempt and Ironwood funding never trigger a sender refresh.
// A native "unknown commit" receipt cannot be induced from outside the engine (see report).
//
// Offline proxy self-test (no network, no chain):  node tests/integration/pq-freshness.mjs --self-test
// Regtest (stack as in pq-roundtrip.mjs):
//   ZAKURAD=/path/zakurad PQ_SIGNER=/path/nu8-pq-signer [ZTREAMER_IMAGE=...] node tests/integration/pq-freshness.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { inspect, promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const { NGHTTP2_CANCEL, NGHTTP2_INTERNAL_ERROR } = http2.constants;
const port = () => new Promise(r => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// Loopback gRPC (h2c) fault proxy. `fault` is read per stream; counts are per gRPC method.
function grpcProxy(upstream) {
  const counts = {}, state = { fault: null, before: null, trace: null };
  let session;
  const up = () => (session && !session.closed && !session.destroyed) ? session
    : (session = http2.connect(upstream).on('error', () => {}));
  const server = http2.createServer();
  server.on('stream', async (stream, headers) => {
    stream.on('error', () => {});
    const method = String(headers[':path']).split('/').pop();
    counts[method] = (counts[method] ?? 0) + 1;
    state.trace?.push(method);
    const fault = state.fault?.method === method ? state.fault : null;
    if (fault?.once) state.fault = null;
    try { if (state.before) await state.before(method); }
    catch { stream.close(NGHTTP2_INTERNAL_ERROR); return; }
    if (fault?.kind === 'drop') { stream.resume(); stream.close(NGHTTP2_CANCEL); return; }
    const out = {};
    for (const [k, v] of Object.entries(headers)) {
      if (k === ':path' || k === ':method' || !k.startsWith(':')) out[k] = v;
    }
    const req = up().request(out);
    req.on('error', () => { if (!stream.closed) stream.close(NGHTTP2_INTERNAL_ERROR); });
    stream.pipe(req);
    let trailers = {};
    req.on('trailers', t => { trailers = t; });
    if (fault?.kind === 'lose-reply') {
      // Let upstream finish the call, then cut the reply off.
      req.resume();
      req.on('close', () => { if (!stream.closed) stream.close(NGHTTP2_INTERNAL_ERROR); });
      return;
    }
    req.on('response', h => {
      if (stream.closed) return;
      if (h['grpc-status'] !== undefined) { stream.respond(h, { endStream: true }); req.resume(); return; }
      stream.respond(h, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers(trailers));
      req.pipe(stream);
    });
  });
  return {
    counts, state,
    listen: async () => { const p = await port(); await new Promise(r => server.listen(p, '127.0.0.1', r)); return p; },
    close: () => new Promise(r => { session?.close(); server.close(() => r()); }),
  };
}

if (process.argv.includes('--self-test')) {
  // An h2c "gRPC" upstream: SendTransaction echoes; Fail answers trailers-only.
  const seen = [];
  const upstream = http2.createServer();
  upstream.on('stream', (s, h) => {
    const chunks = [];
    s.on('data', c => chunks.push(c));
    s.on('end', () => {
      const method = String(h[':path']).split('/').pop();
      seen.push(method);
      if (method === 'Fail') { s.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '5' }, { endStream: true }); return; }
      s.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      s.on('wantTrailers', () => s.sendTrailers({ 'grpc-status': '0' }));
      s.end(Buffer.concat(chunks));
    });
  });
  const upPort = await port();
  await new Promise(r => upstream.listen(upPort, '127.0.0.1', r));
  const proxy = grpcProxy(`http://127.0.0.1:${upPort}`);
  const pPort = await proxy.listen();
  const client = http2.connect(`http://127.0.0.1:${pPort}`);
  const call = (method, body) => new Promise(r => {
    const req = client.request({ ':method': 'POST', ':path': `/svc/${method}`, 'content-type': 'application/grpc' });
    const out = { headers: null, trailers: null, body: [], error: null };
    req.on('response', h => { out.headers = h; });
    req.on('trailers', t => { out.trailers = t; });
    req.on('data', c => out.body.push(c));
    req.on('error', e => { out.error = e.code; });
    req.on('close', () => r({ ...out, rst: req.rstCode, body: Buffer.concat(out.body).toString() }));
    req.end(body);
  });
  const results = {};
  let r = await call('SendTransaction', 'abc');
  assert.equal(r.body, 'abc'); assert.equal(r.trailers['grpc-status'], '0'); results.forward = 'ok';
  r = await call('Fail', 'x');
  assert.equal(r.headers['grpc-status'], '5'); results.trailersOnly = 'ok';
  proxy.state.fault = { method: 'SendTransaction', kind: 'lose-reply', once: true };
  const before = seen.length;
  r = await call('SendTransaction', 'lost');
  assert.equal(r.headers, null); assert.equal(r.body, ''); assert.notEqual(r.rst, 0);
  assert.equal(seen.length, before + 1, 'upstream received the lost call'); results.loseReply = 'ok';
  proxy.state.fault = { method: 'SendTransaction', kind: 'drop', once: true };
  r = await call('SendTransaction', 'dropped');
  assert.equal(r.headers, null); assert.equal(seen.length, before + 1, 'upstream never saw the dropped call');
  results.drop = 'ok';
  let hooked = 0;
  proxy.state.before = async m => { if (m === 'GetAddressUtxos') hooked++; };
  await call('GetAddressUtxos', 'u'); proxy.state.before = null;
  assert.equal(hooked, 1); results.beforeHook = 'ok';
  r = await call('SendTransaction', 'again');
  assert.equal(r.body, 'again'); results.faultClearsAfterOnce = 'ok';
  assert.deepEqual(proxy.counts, { SendTransaction: 4, Fail: 1, GetAddressUtxos: 1 });
  client.close(); await proxy.close(); upstream.close();
  console.log('PASS proxy self-test', JSON.stringify(results));
  process.exit(0);
}

const { createLightClient, createWalletClient, defineNetwork, encodeNetworkParameters } = await import('@zcashlabs/zcash.js');
const exec = promisify(execFile);
const ZAKURAD = process.env.ZAKURAD, SIGNER = process.env.PQ_SIGNER;
assert.ok(ZAKURAD && SIGNER, 'Set ZAKURAD and PQ_SIGNER (see tests/integration/README.md)');
const IMAGE = process.env.ZTREAMER_IMAGE
  ?? 'ghcr.io/zcashlabs/ztreamer@sha256:8dcd7d4517e664bc3333a3fa05a88bede06682987f2e39c65bf13f120e322711';
const DOCKER = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o',
  `UserKnownHostsFile=${process.env.SSH_KNOWN_HOSTS ?? join(homedir(), 'nu8-ssh-known')}`, 'localhost', 'docker'];
const MINER = 'tmLPctKo9j49rtCSKpwEBpLBeykiTGomGQs'; // P2PKH of secret key 1, as upstream's regtest test
const NU8 = 120;
const id = `pq-fresh-${Date.now().toString(36)}`;
const dir = resolve(process.env.EVIDENCE_DIR ?? '.cache/pq-freshness', id);
mkdirSync(dir, { recursive: true });
// BIP39 test vectors: public, disposable.
const PHRASES = {
  s: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  b: 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above',
  r: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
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
const container = `pqfresh-${id}`;
const open = new Set();
const proxy = grpcProxy(`http://127.0.0.1:${gPort}`);
let light;
try {
  for (let i = 0; ; i++) {
    try { cookie = readFileSync(`${dir}/cookie/.cookie`, 'utf8').trim(); await rpc('getblockhash', [0]); break; }
    catch (e) { if (i > 240) throw e; await delay(500); }
  }
  const chainTip = async () => (await rpc('getblockchaininfo')).blocks;
  async function tipSync() {
    const t = await chainTip();
    for (let i = 0; i < 120; i++) { if (light && (await light.getTip()).height >= t) return t; await delay(500); }
    if (light) throw new Error('indexer did not reach tip');
  }
  const mine = async n => { await rpc('generate', [n]); return tipSync(); };
  await rpc('generate', [NU8 + 5]); // legacy coinbase to MINER, mature from 125 blocks on
  await exec(DOCKER[0], [...DOCKER.slice(1), 'run', '-d', '--name', container, '--label', 'zcashjs=pq-freshness',
    '--network', 'host', '--read-only', '--user', '1000:1000', '--tmpfs', '/var/lib/ztreamer:rw,size=2g,uid=1000',
    '--tmpfs', '/tmp', '-v', `${dir}/cookie/.cookie:/run/zakura/cookie:ro`, IMAGE,
    '--remote-rpc', `http://127.0.0.1:${rpcPort}`, '--remote-rpc-cookie', '/run/zakura/cookie',
    '--grpc-listen', `127.0.0.1:${gPort}`, '--metrics-listen', `127.0.0.1:${mPort}`,
    '--index-dir', '/var/lib/ztreamer/index', '--index-map-size', '1073741824']);
  const network = await defineNetwork({ identity: id, genesisHash: await rpc('getblockhash', [0]),
    ...encodeNetworkParameters({ encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1,
      Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 1, Nu8: NU8 }) });
  // The test's own reads go straight to ztreamerd; only the wallets go through the proxy.
  for (let i = 0; ; i++) {
    try { light = await createLightClient(`http://127.0.0.1:${gPort}`, { network }); await light.getTip(); break; }
    catch (e) { if (i > 120) throw e; await delay(500); }
  }
  await tipSync();
  const proxyUrl = `http://127.0.0.1:${await proxy.listen()}`;
  const confirmations = { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: false };
  const persistent = name => ({ kind: 'node-filesystem', path: `${dir}/wallet-${name}` });
  const openWallet = async storage => {
    const w = await createWalletClient(proxyUrl, { network, storage, confirmations, transportOptions: { timeoutMs: 30_000 } });
    open.add(w); return w;
  };
  const close = async w => { open.delete(w); await w.close(); };
  const sync = async (w, bonsai) => {
    await tipSync();
    const r = await w.sync(bonsai ? { bonsai: { accounts: bonsai, discovery: 'public' } } : {});
    assert.equal(r.targetReached, true);
    return r;
  };
  async function untilConfirmed(payment, w) {
    let last;
    for (let i = 0; i < 10; i++) {
      await mine(1);
      await sync(w);
      const done = await payment.wait({ confirmations: 1, signal: AbortSignal.timeout(20_000) })
        .catch(e => { last = e; return null; });
      if (done) return done;
    }
    throw new Error(`payment was not confirmed: ${last?.code ?? ''} ${last?.message ?? ''}`);
  }
  const sends = () => proxy.counts.SendTransaction ?? 0;
  const code = p => p.then(() => null, e => e.code);

  // Sender S: ten separate Bonsai receipts, so every scenario has its own coin.
  let walletS = await openWallet(persistent('s'));
  await sync(walletS);
  const { account: s, signer: signerS } = await walletS.accounts.create({ mnemonic: phrase('s') });
  await signerS.dispose(); // S stays signerless: Bonsai signing is by phrase only.
  const sBonsai = await walletS.addresses.bonsai({ accountId: s.id, mnemonic: phrase('s'), pqOnly: true });
  const walletB = await openWallet(persistent('b'));
  await sync(walletB);
  const { account: b, signer: signerB } = await walletB.accounts.create({ mnemonic: phrase('b') });
  await walletB.accounts.attachSigner({ accountId: b.id, signer: signerB });
  const bIronwood = await walletB.addresses.next({ accountId: b.id,
    request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } });
  const walletR = await openWallet({ kind: 'memory' });
  await sync(walletR);
  const { account: rAcct, signer: signerR } = await walletR.accounts.create({ mnemonic: phrase('r') });
  await signerR.dispose();
  const rBonsai = await walletR.addresses.bonsai({ accountId: rAcct.id, mnemonic: phrase('r'), pqOnly: true });

  await step('fund S with ten Bonsai receipts (legacy coinbase -> PQ output, official crates)', async () => {
    const tip = await chainTip();
    const fee = (await rpc('getstandardfee', []))?.standard_fee ?? 5000;
    const utxos = (await rpc('getaddressutxos', [{ addresses: [MINER] }]))
      .filter(x => x.height > 0 && x.height + 100 <= tip).sort((x, y) => x.height - y.height).slice(0, 10);
    assert.equal(utxos.length, 10);
    const txids = [];
    for (const [i, u] of utxos.entries()) {
      writeFileSync(`${dir}/coinbase-${i}.hex`, await rpc('getrawtransaction', [u.txid, 0]));
      await exec(SIGNER, ['fund', '1', String(NU8), String(tip + 1), String(fee), `${dir}/coinbase-${i}.hex`,
        String(u.outputIndex), String(u.height), sBonsai.address, '2000000', `${dir}/fund-${i}.hex`]);
      txids.push(await rpc('sendrawtransaction', [readFileSync(`${dir}/fund-${i}.hex`, 'utf8').trim()]));
    }
    await mine(2);
    const status = await sync(walletS, [s.id]);
    assert.equal(status.bonsai[0].status, 'complete', J(status.bonsai));
    assert.equal(status.bonsai[0].balance.total, 20_000_000n);
    return { txids };
  });

  const ROUTES = [
    { route: 'bonsai-ironwood', to: bIronwood.address, extra: {} },
    { route: 'bonsai-bonsai', to: rBonsai.address, extra: { allowBonsaiRecipient: true } },
  ];
  const consent = { accounts: [s.id], discovery: 'public' };
  // Discovery tip, or null while discovery no longer covers the wallet tip (stale: the engine
  // withholds the stored balance then). Only a discovery pass makes it cover a new tip.
  const discoveryTip = async () => (await walletS.bonsai.read({ accountId: s.id })).balance?.tipHeight ?? null;
  // Sender discovery passes, counted on the wire: discovery is the only GetTaddressTransactions
  // caller for this transparent-free sender; `perPass` is calibrated from an explicit pass.
  const taddr = () => proxy.counts.GetTaddressTransactions ?? 0;
  let perPass;
  const passes = n => { assert.ok(perPass > 0, 'calibrated'); assert.equal(n % perPass, 0, `${n} reads / ${perPass}`); return n / perPass; };
  const propose = (r, key) => walletS.propose({ accountId: s.id, to: r.to, amount: 300_000n, funding: 'bonsai',
    idempotencyKey: `${id}-${r.route}-${key}`, ...r.extra });
  // Propose and sign at a fully discovered tip; nothing is submitted.
  async function signed(r, key) {
    await sync(walletS, [s.id]);
    const p = await propose(r, key);
    assert.equal(p.route, r.route);
    await walletS.bonsai.sign({ paymentId: p.operationId, funding: [], mnemonic: phrase('s') });
    const st = await walletS.operations.get({ operationId: p.operationId });
    assert.equal(st.steps[0].attempts.length, 0);
    return { operationId: p.operationId, txid: st.steps[0].txid, sha: st.steps[0].exactBytesSha256 };
  }
  await step('calibrate: one explicit sender discovery pass on the wire; ordinary sync does none', async () => {
    await mine(1);
    let t = taddr();
    await walletS.sync();
    const ordinary = taddr() - t;
    assert.equal(ordinary, 0, 'ordinary sync must not read GetTaddressTransactions for counting to hold');
    t = taddr();
    const r = await walletS.bonsai.sync({ accountId: s.id });
    perPass = taddr() - t;
    assert.ok(perPass > 0, `a discovery pass reads the index (${perPass})`);
    await mine(1); await walletS.sync();
    t = taddr();
    await walletS.bonsai.sync({ accountId: s.id });
    assert.equal(taddr() - t, perPass, 'a pass costs the same reads at every one-block advance');
    return { perPass, ordinary, status: r.status };
  });
  const inMempool = async txid => (await rpc('getrawmempool', [])).includes(txid);
  const reserved = []; // operations left ready with their coins locked

  for (const r of ROUTES) {
    await step(`${r.route}: stable tip dispatches exactly once with no sender refresh`, async () => {
      await sync(walletS, [s.id]);
      const tip0 = await discoveryTip(), sent0 = sends(), t0 = taddr();
      const payment = await walletS.send({ accountId: s.id, to: r.to, amount: 300_000n, funding: 'bonsai',
        bonsaiSigner: { mnemonic: phrase('s') }, bonsai: consent, ...r.extra });
      const st = await payment.snapshot();
      assert.equal(st.steps[0].attempts.length, 1, J(st.steps[0].attempts));
      assert.equal(sends() - sent0, 1);
      assert.equal(passes(taddr() - t0), 0, 'no refresh at a stable tip');
      assert.equal(await discoveryTip(), tip0);
      assert.ok(await inMempool(st.steps[0].txid));
      const done = await untilConfirmed(payment, walletS);
      return { txid: done.transactions[0].txid, discoveryTip: tip0, dispatches: sends() - sent0 };
    });

    await step(`${r.route}: one-block advance after signing refreshes once, then dispatches once`, async () => {
      const op = await signed(r, 'advance');
      const tip0 = await discoveryTip();
      const chain = await mine(1);
      const sent0 = sends(), t0 = taddr();
      // Without consent: refused before any attempt, no discovery.
      const refused = await code(walletS.broadcast({ operationId: op.operationId }));
      assert.equal(refused, 'SYNC_REQUIRED');
      assert.equal(passes(taddr() - t0), 0, 'no discovery without consent');
      assert.equal(await discoveryTip(), null, 'sender discovery is stale');
      assert.equal(sends(), sent0);
      const t1 = taddr();
      const phase = (await walletS.broadcast({ operationId: op.operationId, bonsai: consent })).phase;
      const st = await walletS.operations.get({ operationId: op.operationId });
      assert.equal(st.steps[0].attempts.length, 1);
      assert.equal(sends() - sent0, 1);
      const refreshes = passes(taddr() - t1);
      assert.equal(refreshes, 1, 'exactly one sender refresh');
      assert.equal(await discoveryTip(), chain, 'the refresh covers the new tip');
      assert.equal(st.steps[0].txid, op.txid); assert.equal(st.steps[0].exactBytesSha256, op.sha);
      assert.ok(await inMempool(op.txid));
      await untilConfirmed(await walletS.operations.resume({ operationId: op.operationId }), walletS);
      return { phase, refused, discoveryTip: [tip0, chain], dispatches: 1, refreshes };
    });

    await step(`${r.route}: repeated movement stops with SYNC_REQUIRED, zero attempts, operation and locks retained`, async () => {
      const op = await signed(r, 'moving');
      await mine(1);
      const sent0 = sends();
      // Each case is driven only by the proxy hook; the trace is kept as evidence.
      const attempt = async hook => {
        proxy.state.trace = [];
        proxy.state.before = hook;
        const t0 = taddr();
        let e;
        try { e = await walletS.broadcast({ operationId: op.operationId, bonsai: consent }).then(() => null, x => x); }
        finally { proxy.state.before = null; }
        const trace = proxy.state.trace; proxy.state.trace = null;
        console.log('movement case', J({ code: e?.code, message: e?.message, sends: sends() - sent0, taddr: taddr() - t0, trace }));
        assert.equal(e?.code, 'SYNC_REQUIRED', `${e?.code} ${e?.message}`);
        assert.equal(e.operationId, op.operationId, 'actionable: names the retained operation');
        const st = await walletS.operations.get({ operationId: op.operationId });
        assert.equal(st.phase, 'ready'); assert.equal(st.steps[0].attempts.length, 0);
        assert.equal(st.steps[0].txid, op.txid); assert.equal(st.steps[0].exactBytesSha256, op.sha);
        assert.equal(sends(), sent0, 'nothing dispatched');
        return { message: e.message, recovery: e.recovery, refreshes: passes(taddr() - t0), trace };
      };
      // (a) The tip moves before every index read: the ordinary preparation stability guard
      // stops it, before native admission, so a refresh may not even be reached.
      let movedA = 0;
      const a = await attempt(async m => { if (m === 'GetAddressUtxos') { movedA++; proxy.state.trace.push(`mined:${await mine(1)}`); } });
      assert.ok(movedA >= 2, `moved ${movedA}`);
      assert.ok(a.refreshes <= 1, 'bounded refresh');
      // (b) Stale at admission, and the tip moves again right after the one refresh pass:
      // exactly one refresh, then a stop with no second discovery and no attempt.
      await mine(1);
      let afterRefresh = false, movedB = 0;
      const b = await attempt(async m => {
        if (m === 'GetTaddressTransactions') afterRefresh = true;
        // Post-refresh admission re-reads the funding transaction, not the UTXO set.
        else if (m === 'GetTransaction' && afterRefresh && !movedB) { movedB++; proxy.state.trace.push(`mined:${await mine(1)}`); }
      });
      assert.equal(movedB, 1, 'the tip moved after the refresh');
      assert.equal(b.refreshes, 1, 'bounded: one refresh, then stop');
      // The stored balance is withheld while stale; cover the tip again (no dispatch) to read locks.
      await sync(walletS, [s.id]);
      const bal = (await walletS.bonsai.read({ accountId: s.id })).balance;
      assert.ok(bal.locked > 0n, `locks intact ${J(bal)}`);
      assert.equal((await walletS.operations.get({ operationId: op.operationId })).steps[0].attempts.length, 0);
      reserved.push(op);
      return { continuous: { ...a, moved: movedA }, afterRefresh: { ...b, moved: movedB }, locked: bal.locked };
    });

    await step(`${r.route}: signerless persistent reopen, stale: fresh consent required, identical bytes dispatched once`, async () => {
      const op = await signed(r, 'reopen');
      await close(walletS);
      walletS = await openWallet(persistent('s'));
      const reopened = await walletS.operations.get({ operationId: op.operationId });
      assert.equal(reopened.steps[0].txid, op.txid); assert.equal(reopened.steps[0].exactBytesSha256, op.sha);
      const tip0 = await discoveryTip();
      const chain = await mine(1);
      const sent0 = sends(), t0 = taddr();
      const refused = await walletS.broadcast({ operationId: op.operationId }).then(() => null, x => x);
      assert.equal(refused?.code, 'SYNC_REQUIRED');
      assert.equal(passes(taddr() - t0), 0, 'no discovery without consent');
      assert.equal(await discoveryTip(), null, 'stale after reopen and advance');
      const t1 = taddr();
      assert.equal((await walletS.operations.get({ operationId: op.operationId })).steps[0].attempts.length, 0);
      await walletS.broadcast({ operationId: op.operationId, bonsai: consent });
      const st = await walletS.operations.get({ operationId: op.operationId });
      assert.equal(st.steps[0].attempts.length, 1); assert.equal(sends() - sent0, 1);
      assert.equal(st.steps[0].txid, op.txid); assert.equal(st.steps[0].exactBytesSha256, op.sha);
      assert.equal(passes(taddr() - t1), 1, 'one refresh with fresh consent');
      assert.equal(await discoveryTip(), chain);
      const raw = await rpc('getrawtransaction', [op.txid, 0]);
      const { createHash } = await import('node:crypto');
      const sha = createHash('sha256').update(Buffer.from(raw, 'hex')).digest('hex');
      assert.equal(sha, op.sha, 'the node holds the identical bytes');
      await untilConfirmed(await walletS.operations.resume({ operationId: op.operationId }), walletS);
      return { txid: op.txid, sha: op.sha, nodeBytesSha256: sha, refused: refused.code, discoveryTip: [tip0, chain] };
    });

    await step(`${r.route}: lost broadcast reply leaves one unknown attempt, no inline resubmission`, async () => {
      const op = await signed(r, 'lost');
      const tip0 = await discoveryTip(), sent0 = sends(), t0 = taddr();
      proxy.state.fault = { method: 'SendTransaction', kind: 'lose-reply', once: true };
      const first = await walletS.broadcast({ operationId: op.operationId, bonsai: consent })
        .then(v => v.phase, x => `${x.code}`);
      proxy.state.fault = null;
      const st = await walletS.operations.get({ operationId: op.operationId });
      assert.deepEqual(st.steps[0].attempts.map(a => a.outcome), ['unknown'], J(st.steps[0].attempts));
      assert.equal(sends() - sent0, 1, 'one dispatch, no inline retry');
      assert.equal(passes(taddr() - t0), 0); assert.equal(await discoveryTip(), tip0);
      const pooled = await inMempool(op.txid);
      await untilConfirmed(await walletS.operations.resume({ operationId: op.operationId }), walletS);
      return { first, attempts: st.steps[0].attempts.map(a => a.outcome), inMempool: pooled };
    });
  }

  await step('prior (dropped) attempt: a stale broadcast with consent does no sender refresh', async () => {
    const op = await signed(ROUTES[0], 'prior');
    proxy.state.fault = { method: 'SendTransaction', kind: 'drop', once: true };
    await walletS.broadcast({ operationId: op.operationId, bonsai: consent }).catch(() => {});
    proxy.state.fault = null;
    const one = await walletS.operations.get({ operationId: op.operationId });
    assert.equal(one.steps[0].attempts.length, 1);
    assert.equal(await inMempool(op.txid), false);
    await mine(1);
    const t0 = taddr();
    const again = await walletS.broadcast({ operationId: op.operationId, bonsai: consent })
      .then(v => v.phase, x => x.code);
    assert.equal(passes(taddr() - t0), 0, 'an attempted step never refreshes the sender');
    const st = await walletS.operations.get({ operationId: op.operationId });
    return { again, attempts: st.steps[0].attempts.map(a => a.outcome), txid: op.txid };
  });

  await step('Ironwood funding: consent is refused and never refreshes the sender', async () => {
    await sync(walletB);
    const tip0 = await discoveryTip(), sent0 = sends(), t0 = taddr();
    const viaSend = await code(walletB.send({ accountId: b.id, to: sBonsai.address, amount: 100_000n, funding: 'ironwood',
      allowBonsaiRecipient: true, bonsai: { accounts: [b.id], discovery: 'public' } }));
    assert.equal(viaSend, 'INVALID_ARGUMENT');
    const p = await walletB.propose({ accountId: b.id, to: sBonsai.address, amount: 100_000n, funding: 'ironwood',
      allowBonsaiRecipient: true });
    const viaBroadcast = await code(walletB.broadcast({ operationId: p.operationId, bonsai: { accounts: [b.id], discovery: 'public' } }));
    assert.equal(viaBroadcast, 'INVALID_ARGUMENT');
    assert.equal(sends(), sent0); assert.equal(passes(taddr() - t0), 0); assert.equal(await discoveryTip(), tip0);
    return { viaSend, viaBroadcast };
  });

  await step('retained stale operations dispatch later with fresh consent', async () => {
    const out = [];
    for (const op of reserved) {
      await mine(1);
      await walletS.broadcast({ operationId: op.operationId, bonsai: consent });
      const st = await walletS.operations.get({ operationId: op.operationId });
      assert.equal(st.steps[0].txid, op.txid); assert.equal(st.steps[0].attempts.length, 1);
      out.push(op.txid);
    }
    return { dispatched: out };
  });
} catch (e) {
  if (!steps.some(s => s.message === e.message)) {
    steps.push({ label: 'harness', outcome: 'FAIL', message: e.stack });
    console.log('HARNESS FAIL', e.stack);
  }
} finally {
  for (const w of open) await w.close().catch(() => {});
  await proxy.close().catch(() => {});
  await exec(DOCKER[0], [...DOCKER.slice(1), 'logs', container]).then(r => writeFileSync(`${dir}/ztreamerd.log`, r.stdout + r.stderr)).catch(() => {});
  await exec(DOCKER[0], [...DOCKER.slice(1), 'rm', '-f', container]).catch(e => console.log('container rm failed', e.message));
  node.kill('SIGINT');
  await Promise.race([new Promise(r => node.once('exit', r)), delay(15_000)]);
  if (node.exitCode === null) node.kill('SIGKILL');
  closeSync(nodeLog);
  if (!process.env.KEEP_CHAIN) rmSync(`${dir}/chain`, { recursive: true, force: true });
  writeFileSync(`${dir}/results.json`, J({ id, image: IMAGE, proxyCounts: proxy.counts, steps }) + '\n');
  console.log(`Evidence: ${dir}/results.json`);
  process.exit(steps.length && steps.every(s => s.outcome === 'PASS') ? 0 : 1);
}
