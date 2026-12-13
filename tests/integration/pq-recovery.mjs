// Opt-in local regtest (#459 B4): persistent Node recovery of PQ payments across real process
// kills (SIGKILL, not orderly closes), on the same stack as pq-roundtrip.mjs. Every wallet runs in
// a child process (pq-recovery-child.mjs) that announces its commit point and is killed there:
//   1. after the reservation commit (propose)
//   2. after the signed-store commit (sign, no broadcast)
//   3. after the attempt commit, before any byte reaches the server: automatic recovery must
//      send nothing; explicit submission sends the same bytes
//   4. after the server received the transaction, before the wallet recorded the reply: the
//      reopened wallet keeps an uncertain attempt with the same txid, resolved by observation
// plus backfill: a wallet whose pending Bonsai payment was made by the pre-#459 SDK
// (LEGACY_SDK) is discovered on open and submitted through the journal.
// At every point an offline reopen (no sync) lists the operation, its reservation and txid.
//
// ZAKURAD=... PQ_SIGNER=... LEGACY_SDK=/path/to/pre-459/dist/src/index.js node tests/integration/pq-recovery.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createLightClient, defineNetwork, encodeNetworkParameters } from '@zcashlabs/zcash.js';

const exec = promisify(execFile);
const ZAKURAD = process.env.ZAKURAD, SIGNER = process.env.PQ_SIGNER, LEGACY = process.env.LEGACY_SDK;
assert.ok(ZAKURAD && SIGNER, 'Set ZAKURAD and PQ_SIGNER');
const SDK = fileURLToPath(new URL('../../dist/src/index.js', import.meta.url));
const CHILD = fileURLToPath(new URL('./pq-recovery-child.mjs', import.meta.url));
const IMAGE = process.env.ZTREAMER_IMAGE
  ?? 'ghcr.io/zcashlabs/ztreamer@sha256:8dcd7d4517e664bc3333a3fa05a88bede06682987f2e39c65bf13f120e322711';
const DOCKER = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o',
  `UserKnownHostsFile=${process.env.SSH_KNOWN_HOSTS ?? '/home/jack/nu8-ssh-known'}`, 'localhost', 'docker'];
const MINER = 'tmLPctKo9j49rtCSKpwEBpLBeykiTGomGQs';
const NU8 = 120;
const id = `pq-recovery-${Date.now().toString(36)}`;
const dir = resolve(process.env.EVIDENCE_DIR ?? '.cache/pq-recovery', id);
mkdirSync(dir, { recursive: true });
const PHRASE_W = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const PHRASE_D = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above';
const J = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x);
const steps = [];
async function step(label, run) {
  try {
    const result = await run();
    steps.push({ label, outcome: 'PASS', result });
    console.log(`PASS ${label} ${J(result).slice(0, 700)}`);
    return result;
  } catch (e) {
    steps.push({ label, outcome: 'FAIL', code: e.code, message: e.message });
    console.log(`FAIL ${label}: ${e.message}`);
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
  if (d.error) throw new Error(`${method}: ${J(d.error)}`);
  return d.result;
};
const container = `pqrec-${id}`;
let light, genesisHash, children = 0;

/** Runs one wallet process. With `kill`, SIGKILLs it at its announced point. */
function child(config, { kill = false, hook } = {}) {
  const label = `${++children}-${config.action}`;
  const log = openSync(`${dir}/child-${label}.log`, 'w');
  const full = { endpoint: `http://127.0.0.1:${gPort}`, identity: id, genesisHash, nu8: NU8, sdk: SDK, ...config };
  const proc = spawn(process.execPath, [CHILD, JSON.stringify(full)], {
    stdio: ['ignore', 'pipe', log], env: { ...process.env, ...(hook ? { HOOK: hook } : {}) },
  });
  return new Promise((done, fail) => {
    let buffer = '', outcome;
    const timer = setTimeout(() => { proc.kill('SIGKILL'); fail(new Error(`${label} timed out`)); }, 600_000);
    proc.stdout.on('data', chunk => {
      buffer += chunk;
      writeFileSync(`${dir}/child-${label}.out`, buffer);
      for (const line of buffer.split('\n').slice(0, -1)) {
        const [tag, ...rest] = line.split(' ');
        if (outcome) continue;
        if (tag === 'KILLME' && kill) { outcome = { killed: true, at: JSON.parse(rest.join(' ')) }; proc.kill('SIGKILL'); }
        if (tag === 'RESULT') outcome = { result: JSON.parse(rest.join(' ')) };
        if (tag === 'ERROR') outcome = { error: JSON.parse(rest.join(' ')) };
      }
    });
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      closeSync(log);
      if (!outcome) return fail(new Error(`${label} exited ${code ?? signal} without a report`));
      if (outcome.error) return fail(new Error(`${label}: ${outcome.error.code ?? ''} ${outcome.error.detail ?? ''} ${outcome.error.message}`));
      if (kill && !outcome.killed) return fail(new Error(`${label} finished without reaching its kill point: ${J(outcome)}`));
      done({ ...outcome, exit: signal ?? code });
    });
  });
}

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
  await rpc('generate', [NU8 + 8]);
  await exec(DOCKER[0], [...DOCKER.slice(1), 'run', '-d', '--name', container, '--label', 'zcashjs=pq-recovery',
    '--network', 'host', '--read-only', '--user', '1000:1000', '--tmpfs', '/var/lib/ztreamer:rw,size=2g,uid=1000',
    '--tmpfs', '/tmp', '-v', `${dir}/cookie/.cookie:/run/zakura/cookie:ro`, IMAGE,
    '--remote-rpc', `http://127.0.0.1:${rpcPort}`, '--remote-rpc-cookie', '/run/zakura/cookie',
    '--grpc-listen', `127.0.0.1:${gPort}`, '--metrics-listen', `127.0.0.1:${mPort}`,
    '--index-dir', '/var/lib/ztreamer/index', '--index-map-size', '1073741824']);
  genesisHash = await rpc('getblockhash', [0]);
  const network = await defineNetwork({ identity: id, genesisHash,
    ...encodeNetworkParameters({ encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1,
      Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 1, Nu8: NU8 }) });
  for (let i = 0; ; i++) {
    try { light = await createLightClient(`http://127.0.0.1:${gPort}`, { network }); await light.getTip(); break; }
    catch (e) { if (i > 120) throw e; await delay(500); }
  }
  await tipSync();
  const W = { path: `${dir}/wallet-w`, phrase: PHRASE_W };
  const D = { path: `${dir}/wallet-d`, phrase: PHRASE_D };
  let coin = 0;
  async function fund(address, zat, label) {
    const tip = (await rpc('getblockchaininfo')).blocks;
    const fee = (await rpc('getstandardfee', []))?.standard_fee ?? 5000;
    const u = (await rpc('getaddressutxos', [{ addresses: [MINER] }]))
      .filter(x => x.height > 0 && x.height + 100 <= tip).sort((x, y) => x.height - y.height)[coin++];
    writeFileSync(`${dir}/coinbase-${label}.hex`, await rpc('getrawtransaction', [u.txid, 0]));
    await exec(SIGNER, ['fund', '1', String(NU8), String(tip + 1), String(fee), `${dir}/coinbase-${label}.hex`,
      String(u.outputIndex), String(u.height), address, String(zat), `${dir}/fund-${label}.hex`]);
    return rpc('sendrawtransaction', [readFileSync(`${dir}/fund-${label}.hex`, 'utf8').trim()]);
  }
  const offline = op => child({ ...W, action: 'inspect' }).then(r => {
    const found = r.result.operations.find(o => o.operationId === op);
    assert.ok(found, `offline reopen lists ${op}`);
    return { ...r.result, found };
  });

  const w = (await child({ ...W, action: 'init' })).result;
  const d = LEGACY ? (await child({ ...D, sdk: LEGACY, legacy: true, action: 'init' })).result : null;
  await step('fund W twice and D once (legacy coinbase -> PQ outputs)', async () => {
    const txids = [await fund(w.bonsai, 3_000_000, 'w1'), await fund(w.bonsai, 3_000_000, 'w2')];
    if (d) txids.push(await fund(d.bonsai, 2_000_000, 'd1'));
    await mine(2);
    const found = (await child({ ...W, action: 'discover' })).result;
    assert.equal(found.balance.coverage, 'complete', J(found));
    assert.equal(found.balance.total, '6000000');
    return { txids, w: found.balance };
  });

  let op1, signed1, txid1;
  await step('1. SIGKILL after the reservation commit; offline reopen keeps the reserved, unsigned operation', async () => {
    await tipSync();
    const killed = await child({ ...W, action: 'propose', to: w.ironwood, amount: '1000000', key: `${id}-1` }, { kill: true });
    op1 = killed.at.operationId;
    const seen = await offline(op1);
    assert.equal(seen.found.phase, 'proposed');
    assert.equal(seen.found.pq.funding, 'bonsai');
    assert.equal(seen.found.steps[0].txid, null, 'nothing signed');
    assert.equal(seen.balance.locked, '3000000', 'the reservation stays associated: one note locked');
    assert.equal(seen.proposals[op1].reviewCommitment, killed.at.reviewCommitment);
    return { exit: killed.exit, operationId: op1, found: seen.found, proposal: seen.proposals[op1] };
  });
  await step('2. SIGKILL after the signed-store commit; reopen keeps the txid and bytes and never re-signs', async () => {
    const killed = await child({ ...W, action: 'sign', operationId: op1 }, { kill: true });
    signed1 = killed.at.state.steps[0];
    txid1 = signed1.txid;
    assert.ok(txid1);
    const first = await offline(op1), second = await offline(op1);
    for (const seen of [first, second]) {
      assert.equal(seen.found.steps[0].txid, txid1, 'the committed txid survives');
      assert.equal(seen.found.steps[0].exactBytesSha256, signed1.exactBytesSha256, 'the same signed bytes');
      assert.equal(seen.balance.locked, '3000000', 'still reserved');
      assert.deepEqual(seen.found.steps[0].attempts, []);
    }
    return { exit: killed.exit, txid: txid1, phase: first.found.phase, pq: first.found.pq, balance: first.balance };
  });
  await step('3. SIGKILL after the attempt commit, before any byte reached the server; automatic recovery sends nothing', async () => {
    const killed = await child({ ...W, action: 'broadcast', operationId: op1 }, { kill: true, hook: 'block' });
    assert.equal((await rpc('getrawmempool', [])).includes(txid1), false, 'the server never saw it');
    const recovery = { mode: 'online', timeoutMs: 20_000, rebroadcast: { mode: 'previously-dispatched', maxAttempts: 3, minIntervalMs: 1 } };
    const reopened = (await child({ ...W, action: 'inspect', recovery, settleMs: 3000 }, { hook: 'count' })).result;
    const found = reopened.operations.find(o => o.operationId === op1);
    assert.equal(reopened.sends, 0, 'zero broadcaster sends on automatic recovery');
    assert.equal(found.steps[0].txid, txid1);
    assert.deepEqual(found.steps[0].attempts.map(a => [a.outcome, a.diagnosticCode]), [['unknown', 'INTERRUPTED']]);
    assert.equal((await rpc('getrawmempool', [])).includes(txid1), false);
    const explicit = (await child({ ...W, action: 'broadcast', operationId: op1 }, { hook: 'count' })).result;
    assert.equal(explicit.sends, 1, 'explicit submission sends once');
    assert.equal(explicit.state.steps[0].txid, txid1, 'identical transaction');
    assert.ok((await rpc('getrawmempool', [])).includes(txid1));
    await mine(1);
    const observed = (await child({ ...W, action: 'observe', operationId: op1 }, { hook: 'count' })).result;
    assert.equal(observed.done.txid, txid1);
    assert.equal(observed.sends, 0);
    return { killedAt: killed.at.point, attemptsAfterReopen: found.steps[0].attempts, explicit: explicit.state.steps[0].attempts,
      mined: observed.done };
  });
  let op2, txid2;
  await step('4. SIGKILL after the server received the transaction, before the reply was recorded; resolved by observation', async () => {
    const made = (await child({ ...W, action: 'propose-sign', to: w.ironwood, amount: '1000000', key: `${id}-2` })).result;
    op2 = made.operationId;
    txid2 = made.state.steps[0].txid;
    const killed = await child({ ...W, action: 'broadcast', operationId: op2 }, { kill: true, hook: 'forward' });
    assert.ok((await rpc('getrawmempool', [])).includes(txid2), 'the server accepted it');
    const recovery = { mode: 'online', timeoutMs: 20_000, rebroadcast: { mode: 'previously-dispatched', maxAttempts: 3, minIntervalMs: 1 } };
    const reopened = (await child({ ...W, action: 'inspect', recovery, settleMs: 3000 }, { hook: 'count' })).result;
    const found = reopened.operations.find(o => o.operationId === op2);
    assert.equal(found.steps[0].txid, txid2, 'the same txid');
    assert.deepEqual(found.steps[0].attempts.map(a => a.outcome), ['unknown'], 'an uncertain attempt is kept');
    assert.equal(reopened.balance.locked, '3000000', 'its note is still reserved');
    await mine(1);
    const observed = (await child({ ...W, action: 'observe', operationId: op2 }, { hook: 'count' })).result;
    assert.equal(observed.done.txid, txid2);
    return { killedAt: killed.at, recoverySends: reopened.sends, attempts: found.steps[0].attempts,
      observation: found.steps[0].observation, mined: observed.done, observeSends: observed.sends };
  });
  if (d) {
    let legacyPayment, backfilled;
    await step('backfill: a pending payment made by the pre-#459 SDK', async () => {
      await tipSync();
      legacyPayment = (await child({ ...D, sdk: LEGACY, legacy: true, action: 'legacy-pay', to: d.ironwood, amount: '500000' })).result;
      assert.equal(legacyPayment.status, 'signed');
      return legacyPayment;
    });
    await step('backfill: the upgraded wallet discovers it on open, offline, and submits it through the journal', async () => {
      const seen = (await child({ ...D, action: 'inspect' })).result;
      assert.equal(seen.operations.length, 1, J(seen.operations));
      backfilled = seen.operations[0];
      assert.ok(backfilled.pq, 'a PQ operation');
      assert.ok(backfilled.steps[0].txid, 'its signed txid is known');
      const sent = (await child({ ...D, action: 'legacy-broadcast', paymentId: legacyPayment.paymentId }, { hook: 'count' })).result;
      assert.equal(sent.sends, 1);
      assert.equal(sent.out.txid, backfilled.steps[0].txid, 'the same transaction');
      await mine(1);
      const observed = (await child({ ...D, action: 'observe', operationId: backfilled.operationId })).result;
      assert.equal(observed.done.txid, backfilled.steps[0].txid);
      return { operation: backfilled, broadcast: sent.out, mined: observed.done };
    });
  } else {
    steps.push({ label: 'backfill', outcome: 'SKIPPED', message: 'LEGACY_SDK not set' });
  }
} catch (e) {
  if (!steps.some(s => s.message === e.message)) {
    steps.push({ label: 'harness', outcome: 'FAIL', message: e.stack });
    console.log('HARNESS FAIL', e.stack);
  }
} finally {
  await exec(DOCKER[0], [...DOCKER.slice(1), 'logs', container]).then(r => writeFileSync(`${dir}/ztreamerd.log`, r.stdout + r.stderr)).catch(() => {});
  await exec(DOCKER[0], [...DOCKER.slice(1), 'rm', '-f', container]).catch(e => console.log('container rm failed', e.message));
  node.kill('SIGINT');
  await Promise.race([new Promise(r => node.once('exit', r)), delay(15_000)]);
  if (node.exitCode === null) node.kill('SIGKILL');
  closeSync(nodeLog);
  if (!process.env.KEEP_CHAIN) rmSync(`${dir}/chain`, { recursive: true, force: true });
  writeFileSync(`${dir}/results.json`, J({ id, image: IMAGE, legacySdk: LEGACY ?? null, steps }) + '\n');
  console.log(`Evidence: ${dir}/results.json`);
  process.exit(steps.length && steps.every(s => s.outcome !== 'FAIL') ? 0 : 1);
}
