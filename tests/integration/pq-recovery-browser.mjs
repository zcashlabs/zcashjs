// Opt-in local regtest (#459 B4): persistent browser-opfs recovery of a real Bonsai payment in
// headless Firefox. The WASM wallet talks to the regtest ztreamerd with the SDK's own
// gRPC-Web transport through a same-origin relay in this server (gRPC-Web <-> HTTP/2 gRPC,
// bytes unchanged). The Firefox profile, and so OPFS, persists across browser processes.
// At each commit point the page announces itself and the harness SIGKILLs the Firefox
// process tree (not a close, not a navigation); every reopen is a new Firefox process, and
// inspections reload the page twice in the same process:
//   1. after the reservation commit      2. after the signed-store commit
//   3. after the attempt commit, before the relay saw any byte (automatic recovery sends nothing)
//   4. after the server accepted the transaction, before the SDK saw the reply
//
// PQ_BROWSER_ENCRYPTED=1 runs the same points on an encrypted OPFS wallet (one 32-byte key on
// every reopen), then checks that a wrong key and no key are refused and that a further
// reopen with the key still holds every operation.
//
// ZAKURAD=... PQ_SIGNER=... [PQ_BROWSER_ENCRYPTED=1] node tests/integration/pq-recovery-browser.mjs
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Metadata, credentials } from '@grpc/grpc-js';
import { createLightClient, defineNetwork, encodeNetworkParameters } from '@zcashlabs/zcash.js';
import { J, PARAMETERS, startStack } from './pq-stack.mjs';

const ZAKURAD = process.env.ZAKURAD, SIGNER = process.env.PQ_SIGNER;
assert.ok(ZAKURAD && SIGNER, 'Set ZAKURAD and PQ_SIGNER');
const root = resolve(import.meta.dirname, '../..');
assert.ok(existsSync(join(root, 'dist/src/index.js')), 'run npm run build first');
const ENCRYPTED = process.env.PQ_BROWSER_ENCRYPTED === '1';
const id = `pq-browser-${ENCRYPTED ? 'enc-' : ''}${Date.now().toString(36)}`;
const dir = resolve(process.env.EVIDENCE_DIR ?? '.cache/pq-recovery-browser', id);
const profile = `${dir}/firefox-profile`;
mkdirSync(profile, { recursive: true });
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const SERVICE = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/';
const STREAMS = new Set(['GetSubtreeRoots', 'GetBlockRange', 'GetTaddressTransactions', 'GetMempoolStream']);
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
const steps = [];
async function step(label, run) {
  try {
    const result = await run();
    steps.push({ label, outcome: 'PASS', result });
    console.log(`PASS ${label} ${J(result).slice(0, 700)}`);
    return result;
  } catch (e) {
    steps.push({ label, outcome: 'FAIL', message: e.message });
    console.log(`FAIL ${label}: ${e.message}`);
    throw e;
  }
}

const stack = await startStack({ dir, label: 'pq-browser', zakurad: ZAKURAD, signer: SIGNER });
const relayed = [];
let server, grpc;
try {
  grpc = new Client(stack.grpc, credentials.createInsecure());
  const frame = (flag, bytes) => { const f = Buffer.alloc(5 + bytes.length); f[0] = flag; f.writeUInt32BE(bytes.length, 1); bytes.copy(f, 5); return f; };
  const grpcWeb = (res, messages, status, detail) => {
    const trailer = Buffer.from(`grpc-status:${status}\r\n${detail ? `grpc-message:${encodeURIComponent(detail).slice(0, 200)}\r\n` : ''}`);
    const body = Buffer.concat([...messages.map(m => frame(0, m)), frame(128, trailer)]);
    res.writeHead(200, { 'content-type': 'application/grpc-web-text+proto' }).end(body.toString('base64'));
  };
  /** gRPC-Web text -> HTTP/2 gRPC, unchanged message bytes. */
  const relay = (req, res, method) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const wire = Buffer.from(Buffer.concat(chunks).toString('latin1'), 'base64');
      const message = wire.subarray(5, 5 + wire.readUInt32BE(1));
      relayed.push(method);
      const pass = x => x, path = SERVICE + method;
      if (!STREAMS.has(method)) {
        grpc.makeUnaryRequest(path, pass, pass, message, new Metadata(), { deadline: Date.now() + 30_000 },
          (error, value) => grpcWeb(res, error ? [] : [value], error ? error.code : 0, error?.details));
        return;
      }
      const out = [];
      const call = grpc.makeServerStreamRequest(path, pass, pass, message, new Metadata(), { deadline: Date.now() + 60_000 });
      call.on('data', m => out.push(m));
      call.on('error', e => grpcWeb(res, out, e.code, e.details));
      call.on('end', () => { if (!res.headersSent) grpcWeb(res, out, 0); });
    });
  };
  const page = '<!doctype html><meta charset="utf-8"><title>pq recovery</title><script type="module">'
    + "import { start } from '/tests/integration/pq-recovery-page.js'; start();</script>";
  server = createServer((req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    const path = new URL(req.url, 'http://local').pathname;
    if (req.method === 'POST' && path.startsWith(SERVICE)) return relay(req, res, path.slice(SERVICE.length));
    let body;
    if (path === '/') body = page;
    else if (['/dist/', '/tests/integration/'].some(prefix => path.startsWith(prefix)) && !path.includes('..')) {
      try { body = readFileSync(join(root, path)); } catch { /* 404 */ }
    }
    if (body === undefined) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': path === '/' ? 'text/html' : TYPES[extname(path)] ?? 'application/octet-stream' });
    res.end(body);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const network = await defineNetwork({ identity: id, genesisHash: stack.genesisHash, ...encodeNetworkParameters(PARAMETERS) });
  let light;
  for (let i = 0; ; i++) {
    try { light = await createLightClient(`http://${stack.grpc}`, { network }); await light.getTip(); break; }
    catch (e) { if (i > 120) throw e; await delay(500); }
  }
  stack.useLight(light);
  await stack.tipSync();
  const protocolless = { identity: id, genesisHash: stack.genesisHash, parameters: PARAMETERS, storage: 'pq-recovery', phrase: PHRASE,
    ...(ENCRYPTED ? { encryptionKey: '07'.repeat(32) } : {}) };

  /** One Firefox process on the persistent profile; `loads` page loads; SIGKILL at a KILLME. */
  let browsers = 0;
  async function browser(config, { kill = false, loads = 1 } = {}) {
    const label = `${++browsers}-${config.action}`;
    const driver = spawn(process.env.GECKODRIVER ?? 'geckodriver', ['--host', '127.0.0.1', '--port', '0', '--websocket-port', '0'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '', endpoint, session, pid;
    for (const s of [driver.stdout, driver.stderr]) s.on('data', c => { log += c; });
    const request = async (path, method = 'GET', body) => {
      const response = await fetch(`http://${endpoint}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      const { value } = await response.json();
      if (!response.ok) throw Error(`${path}: ${J(value)}`);
      return value;
    };
    try {
      for (const until = Date.now() + 30000; !endpoint; await delay(50)) {
        endpoint = log.match(/Listening on (127\.0\.0\.1:\d+)/)?.[1];
        assert.ok(Date.now() < until, `geckodriver did not start: ${log}`);
      }
      const created = await request('/session', 'POST', { capabilities: { alwaysMatch: { browserName: 'firefox',
        'moz:firefoxOptions': { ...(process.env.FIREFOX ? { binary: process.env.FIREFOX } : {}), args: ['-headless', '-profile', profile] } } } });
      session = created.sessionId;
      pid = created.capabilities['moz:processID'];
      const answers = [];
      for (let load = 0; load < loads; load++) {
        await request(`/session/${session}/url`, 'POST', { url: `${origin}/?config=${encodeURIComponent(J(config))}` });
        let answer;
        for (const until = Date.now() + 900_000; !answer; await delay(200)) {
          assert.ok(Date.now() < until, `${label}: page deadline`);
          answer = await request(`/session/${session}/execute/sync`, 'POST', { script: 'return window.pqResult || null;', args: [] });
        }
        writeFileSync(`${dir}/browser-${label}-${load}.json`, J(answer));
        if (answer.tag === 'ERROR') throw new Error(`${label}: ${answer.value.code ?? ''} ${answer.value.detail ?? ''} ${answer.value.message}\n${answer.value.stack}`);
        if (answer.tag === 'KILLME') {
          if (!kill) throw new Error(`${label}: unexpected kill point ${J(answer.value)}`);
          // Kill the whole Firefox process tree at once: no unload, no orderly close.
          const tree = execFileSync('pgrep', ['-f', profile]).toString().trim().split('\n').map(Number).filter(Boolean);
          for (const p of tree) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
          session = undefined;
          return { killed: true, at: answer.value, pid, tree: tree.length };
        }
        answers.push(answer.value);
      }
      if (kill) throw new Error(`${label}: finished without reaching its kill point`);
      return { result: answers.at(-1), loads: answers, pid };
    } finally {
      if (session) await fetch(`http://${endpoint}/session/${session}`, { method: 'DELETE' }).catch(() => {});
      driver.kill('SIGKILL');
      for (let i = 0; i < 50; i++) {
        try { execFileSync('pgrep', ['-f', profile]); await delay(100); } catch { break; }
      }
    }
  }
  const sameAcrossLoads = (r, op) => {
    const views = r.loads.map(l => l.operations.find(o => o.operationId === op));
    for (const v of views) assert.deepEqual(v, views[0], 'each page load sees the same operation');
    return views[0];
  };
  const recovery = { mode: 'online', timeoutMs: 20_000, rebroadcast: { mode: 'previously-dispatched', maxAttempts: 3, minIntervalMs: 1 } };

  const w = (await browser({ ...protocolless, action: 'init' })).result;
  await step('fund the OPFS wallet\'s Bonsai receiver twice; the browser discovers it', async () => {
    const txids = [await stack.fund(w.bonsai, 3_000_000, 'b1'), await stack.fund(w.bonsai, 3_000_000, 'b2'), await stack.fund(w.bonsai, 3_000_000, 'b3')];
    await stack.mine(2);
    const found = (await browser({ ...protocolless, action: 'discover' })).result;
    assert.equal(found.balance.coverage, 'complete', J(found));
    assert.equal(found.balance.total, '9000000');
    return { txids, balance: found.balance };
  });
  let op1, txid1, bytes1;
  await step('1. SIGKILL Firefox after the reservation commit; reopen (2 page loads) keeps the reserved, unsigned operation', async () => {
    await stack.tipSync();
    const killed = await browser({ ...protocolless, action: 'propose', to: w.ironwood, amount: '1000000', key: `${id}-1` }, { kill: true });
    op1 = killed.at.operationId;
    const seen = await browser({ ...protocolless, action: 'inspect' }, { loads: 2 });
    const found = sameAcrossLoads(seen, op1);
    assert.equal(found.phase, 'proposed');
    assert.equal(found.steps[0].txid, null);
    assert.equal(seen.result.balance.locked, '3000000', 'the reservation stays associated');
    assert.equal(seen.result.proposals[op1].reviewCommitment, killed.at.reviewCommitment);
    return { killed, found, proposal: seen.result.proposals[op1], balance: seen.result.balance };
  });
  await step('2. SIGKILL Firefox after the signed-store commit; reopen keeps txid and bytes; signing again changes nothing', async () => {
    const killed = await browser({ ...protocolless, action: 'sign', operationId: op1 }, { kill: true });
    txid1 = killed.at.state.steps[0].txid;
    bytes1 = killed.at.state.steps[0].exactBytesSha256;
    assert.ok(txid1 && bytes1);
    const seen = await browser({ ...protocolless, action: 'inspect', resign: op1 }, { loads: 2 });
    const found = sameAcrossLoads(seen, op1);
    assert.equal(found.steps[0].txid, txid1);
    assert.equal(found.steps[0].exactBytesSha256, bytes1);
    assert.deepEqual(found.steps[0].attempts, []);
    assert.equal(seen.result.balance.locked, '3000000');
    for (const load of seen.loads) {
      assert.ok(['answered-from-store', 'ALREADY_SIGNED'].includes(load.resigned), load.resigned);
      const after = load.after.find(o => o.operationId === op1);
      assert.equal(after.steps[0].exactBytesSha256, bytes1, 'no re-sign');
    }
    return { killed: killed.at.point, txid: txid1, bytes: bytes1, resigned: seen.loads.map(l => l.resigned) };
  });
  await step('3. SIGKILL Firefox after the attempt commit, before any byte left; automatic recovery sends nothing', async () => {
    const before = relayed.filter(m => m === 'SendTransaction').length;
    const killed = await browser({ ...protocolless, action: 'broadcast', operationId: op1, hook: 'block' }, { kill: true });
    assert.equal(relayed.filter(m => m === 'SendTransaction').length, before, 'the relay never saw it');
    const seen = await browser({ ...protocolless, action: 'inspect', recovery, settleMs: 3000, hook: 'count' }, { loads: 2 });
    const found = sameAcrossLoads(seen, op1);
    assert.deepEqual(seen.loads.map(l => l.sends), [0, 0], 'zero sends on automatic recovery');
    assert.equal(relayed.filter(m => m === 'SendTransaction').length, before);
    assert.equal(found.steps[0].txid, txid1);
    assert.deepEqual(found.steps[0].attempts.map(a => [a.outcome, a.diagnosticCode]), [['unknown', 'INTERRUPTED']]);
    const explicit = (await browser({ ...protocolless, action: 'broadcast', operationId: op1, hook: 'count' })).result;
    assert.equal(explicit.sends, 1);
    assert.equal(explicit.state.steps[0].txid, txid1);
    assert.equal(explicit.state.steps[0].exactBytesSha256, bytes1, 'the same bytes');
    assert.ok((await stack.mempool()).includes(txid1));
    await stack.mine(1);
    const observed = (await browser({ ...protocolless, action: 'observe', operationId: op1, hook: 'count' })).result;
    assert.equal(observed.done.txid, txid1);
    assert.equal(observed.sends, 0);
    return { killed: killed.at.point, attempts: found.steps[0].attempts, explicit: explicit.state.steps[0].attempts, mined: observed.done };
  });
  await step('4. SIGKILL Firefox after the server accepted the transaction, before the SDK saw the reply', async () => {
    const made = (await browser({ ...protocolless, action: 'propose-sign', to: w.ironwood, amount: '1000000', key: `${id}-2` })).result;
    const op2 = made.operationId, txid2 = made.state.steps[0].txid;
    const killed = await browser({ ...protocolless, action: 'broadcast', operationId: op2, hook: 'forward' }, { kill: true });
    assert.ok((await stack.mempool()).includes(txid2), 'the server accepted it');
    const seen = await browser({ ...protocolless, action: 'inspect', recovery, settleMs: 3000, hook: 'count' }, { loads: 2 });
    const found = sameAcrossLoads(seen, op2);
    assert.equal(found.steps[0].txid, txid2);
    assert.equal(found.steps[0].exactBytesSha256, made.state.steps[0].exactBytesSha256);
    assert.deepEqual(found.steps[0].attempts.map(a => a.outcome), ['unknown'], 'an uncertain attempt is kept');
    await stack.mine(1);
    const observed = (await browser({ ...protocolless, action: 'observe', operationId: op2, hook: 'count' })).result;
    assert.equal(observed.done.txid, txid2);
    return { killed: killed.at, recoverySends: seen.loads.map(l => l.sends), attempts: found.steps[0].attempts,
      mined: observed.done, observeSends: observed.sends };
  });
  await step('5. caller abort while the attempt commits, before the broadcaster; recovery sends nothing until explicit submission', async () => {
    const made = (await browser({ ...protocolless, action: 'propose-sign', to: w.ironwood, amount: '1000000', key: `${id}-5` })).result;
    const op5 = made.operationId, txid5 = made.state.steps[0].txid;
    const before = relayed.filter(m => m === 'SendTransaction').length;
    const aborted = (await browser({ ...protocolless, action: 'broadcast', operationId: op5, hook: 'abort-after-commit' })).result;
    assert.match(aborted.out, /^ABORTED/);
    assert.equal(aborted.sends, 0);
    assert.deepEqual(aborted.state.steps[0].attempts.map(a => [a.outcome, a.diagnosticCode]), [['unknown', 'INTERRUPTED']]);
    const seen = await browser({ ...protocolless, action: 'inspect', recovery, settleMs: 3000, hook: 'count' }, { loads: 2 });
    assert.deepEqual(seen.loads.map(l => l.sends), [0, 0], 'zero automatic sends');
    assert.equal(relayed.filter(m => m === 'SendTransaction').length, before, 'the relay never saw it');
    const found = seen.result.after.find(o => o.operationId === op5);
    assert.deepEqual(found.steps[0].attempts.map(a => [a.outcome, a.diagnosticCode]), [['unknown', 'INTERRUPTED']]);
    const explicit = (await browser({ ...protocolless, action: 'broadcast', operationId: op5, hook: 'count' })).result;
    assert.equal(explicit.sends, 1);
    assert.equal(explicit.state.steps[0].exactBytesSha256, made.state.steps[0].exactBytesSha256, 'identical bytes');
    assert.ok((await stack.mempool()).includes(txid5));
    await stack.mine(1);
    const observed = (await browser({ ...protocolless, action: 'observe', operationId: op5 })).result;
    assert.equal(observed.done.txid, txid5);
    return { attempts: found.steps[0].attempts, explicit: explicit.state.steps[0].attempts, mined: observed.done };
  });
  if (ENCRYPTED) {
    await step('6. encrypted OPFS: a wrong key and no key are refused; another reopen with the key keeps every operation', async () => {
      const before = (await browser({ ...protocolless, action: 'inspect' })).result;
      const wrong = (await browser({ ...protocolless, action: 'refused', encryptionKey: '08'.repeat(32) })).result;
      const none = (await browser({ ...protocolless, action: 'refused', encryptionKey: undefined })).result;
      assert.deepEqual([wrong.opened, none.opened], ['STORAGE_KEY_MISMATCH', 'STORAGE_KEY_MISMATCH']);
      assert.equal(wrong.header, 'ZJSWENC1', 'the OPFS database is encrypted at rest');
      const after = await browser({ ...protocolless, action: 'inspect' }, { loads: 2 });
      for (const load of after.loads) {
        assert.deepEqual(load.operations, before.operations, 'every operation survives the refused openings');
        assert.deepEqual(load.balance, before.balance);
      }
      assert.equal(before.operations.length, 3);
      return { refused: [wrong.opened, none.opened], header: wrong.header, operations: before.operations.length, balance: before.balance };
    });
  }
} catch (e) {
  if (!steps.some(s => s.message === e.message)) {
    steps.push({ label: 'harness', outcome: 'FAIL', message: e.stack });
    console.log('HARNESS FAIL', e.stack);
  }
} finally {
  grpc?.close();
  server?.close();
  await stack.stop();
  writeFileSync(`${dir}/results.json`, J({ id, browser: 'firefox-headless', encrypted: ENCRYPTED, relayed: relayed.length, steps }) + '\n');
  console.log(`Evidence: ${dir}/results.json`);
  process.exit(steps.length && steps.every(s => s.outcome === 'PASS') ? 0 : 1);
}
