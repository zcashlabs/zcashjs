// Opt-in local regtest (#455 acceptance): several pending payments in different phases at once
// on one persistent Node wallet, a SIGKILL, and a reopen that knows no operation ID. Same stack
// as pq-recovery.mjs (pq-stack.mjs). Before the kill, one wallet holds concurrently:
//   - an ordinary payment the server accepted, awaiting mining
//   - an ordinary payment built and exported for an external signer (PCZT handoff)
//   - a Bonsai payment reserved and unsigned
//   - a Bonsai payment signed and never broadcast
//   - an ordinary unbuilt proposal
// The reopened wallet enumerates them with operations.list(), identifies each by its stored
// phase/funding, and resolves each: wait, resume the same artifact, sign the reserved one,
// broadcast the signed one's identical bytes, abandon the unbuilt one. Recovery at open (offline
// and online with exact-byte rebroadcast) first-dispatches nothing, rebuilds nothing and re-signs
// nothing (an online policy may only resend the already dispatched step's identical bytes);
// afterwards every payment is mined or abandoned and balances/history agree with the fees paid.
// Runs once with plain and once with encrypted storage (the same key on every reopen).
//
// ZAKURAD=... PQ_SIGNER=... [MODES=plain,encrypted] node tests/integration/multi-pending-restart.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createLightClient, defineNetwork, encodeNetworkParameters } from '@zcashlabs/zcash.js';
import { IMAGE, J, NU8, PARAMETERS, startStack } from './pq-stack.mjs';

const ZAKURAD = process.env.ZAKURAD, SIGNER = process.env.PQ_SIGNER;
assert.ok(ZAKURAD && SIGNER, 'Set ZAKURAD and PQ_SIGNER');
const MODES = (process.env.MODES ?? 'plain,encrypted').split(',');
const SDK = fileURLToPath(new URL('../../dist/src/index.js', import.meta.url));
const CHILD = fileURLToPath(new URL('./multi-pending-restart-child.mjs', import.meta.url));
const id = `multi-pending-${Date.now().toString(36)}`;
const dir = resolve(process.env.EVIDENCE_DIR ?? '.cache/multi-pending-restart', id);
mkdirSync(dir, { recursive: true });
const PHRASES = {
  plain: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  encrypted: 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong',
};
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
const stack = await startStack({ dir, label: 'multi-pending', zakurad: ZAKURAD, signer: SIGNER });
const { rpc, mine } = stack;
const genesisHash = stack.genesisHash;
const gPort = stack.grpc.split(':')[1];
let children = 0;

function child(config, { kill = false } = {}) {
  const label = `${++children}-${config.action}`;
  const log = openSync(`${dir}/child-${label}.log`, 'w');
  const full = { endpoint: `http://127.0.0.1:${gPort}`, identity: id, genesisHash, nu8: NU8, sdk: SDK, ...config };
  const proc = spawn(process.execPath, [CHILD, JSON.stringify(full)], { stdio: ['ignore', 'pipe', log] });
  return new Promise((done, fail) => {
    let buffer = '', outcome;
    const timer = setTimeout(() => { proc.kill('SIGKILL'); fail(new Error(`${label} timed out`)); }, 900_000);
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

const KINDS = ['bonsai-reserved', 'bonsai-signed', 'ordinary-dispatched', 'ordinary-exported', 'ordinary-unbuilt'];
const byKind = classified => Object.fromEntries(classified.map(c => [c.kind, c.state]));
const retry = { mode: 'online', timeoutMs: 20_000, rebroadcast: { mode: 'previously-dispatched', maxAttempts: 3, minIntervalMs: 1 } };
const pool = b => BigInt(b.ironwood.total) + BigInt(b.bonsai.total);

async function scenario(mode) {
  const W = { path: `${dir}/wallet-${mode}`, phrase: PHRASES[mode],
    ...(mode === 'encrypted' ? { encryptionKey: randomBytes(32).toString('hex') } : {}) };
  const tag = `${id}-${mode}`;
  const w = (await child({ ...W, action: 'init' })).result;
  let funded, facts;
  await step(`${mode}: fund five Bonsai notes, then three Bonsai payments to own Ironwood`, async () => {
    for (let i = 0; i < 5; i++) await stack.fund(w.bonsai, 3_000_000, `${mode}-${i}`);
    await mine(2);
    const paid = (await child({ ...W, action: 'pay-bonsai', to: w.ironwood, amounts: ['1000000', '1000000', '1000000'], key: `${tag}-fund` })).result;
    assert.equal(paid.sends, 3);
    // Received Ironwood notes become spendable once a later sync completes their witnesses.
    for (let i = 0; i < 4; i++) {
      await mine(1);
      const settled = (await child({ ...W, action: 'settle' })).result;
      assert.ok(settled.operations.every(o => o.phase === 'complete'), J(settled.operations));
      funded = settled.balance;
      if (funded.ironwood.pendingSpendability === '0') break;
    }
    assert.equal(funded.bonsai.coverage, 'complete', J(funded));
    assert.ok(BigInt(funded.ironwood.spendable) >= 3_000_000n, J(funded.ironwood));
    assert.equal(funded.ironwood.locked, '0');
    return { ironwood: funded.ironwood, bonsai: funded.bonsai };
  });
  await step(`${mode}: five concurrent pending operations in different phases, then SIGKILL`, async () => {
    await stack.tipSync();
    const killed = await child({ ...W, action: 'setup', to: w.ironwood, key: tag }, { kill: true });
    facts = killed.at.facts;
    assert.equal(killed.at.sends, 1, 'only the ordinary send was dispatched');
    const mempool = await rpc('getrawmempool', []);
    assert.deepEqual(mempool, [facts.ordinaryDispatched.steps[0].txid], 'the server holds only the dispatched payment');
    assert.ok(facts.bonsaiSigned.steps[0].txid && facts.bonsaiSigned.steps[0].exactBytesSha256);
    return { exit: killed.exit, facts: { ...facts, balance: undefined }, balanceAtKill: {
      ironwood: facts.balance.ironwood, bonsaiLocked: facts.balance.bonsai.locked } };
  });
  const expectInventory = (seen, label, policy) => {
    const k = byKind(seen.classified);
    assert.deepEqual(seen.classified.map(c => c.kind).sort(), KINDS, `${label}: five pending, one of each kind: ${J(seen.classified)}`);
    assert.equal(k['ordinary-dispatched'].operationId, facts.ordinaryDispatched.operationId);
    assert.equal(k['ordinary-dispatched'].steps[0].txid, facts.ordinaryDispatched.steps[0].txid);
    assert.equal(k['ordinary-dispatched'].steps[0].exactBytesSha256, facts.ordinaryDispatched.steps[0].exactBytesSha256);
    assert.equal(k['ordinary-exported'].operationId, facts.ordinaryExported.operationId);
    assert.equal(k['ordinary-unbuilt'].operationId, facts.ordinaryUnbuilt.operationId);
    assert.equal(k['bonsai-reserved'].operationId, facts.bonsaiReserved.operationId);
    assert.equal(k['bonsai-reserved'].steps[0].txid, null, 'never signed by recovery');
    assert.equal(seen.proposals[facts.bonsaiReserved.operationId].reviewCommitment, facts.bonsaiReserved.reviewCommitment);
    assert.equal(k['bonsai-signed'].operationId, facts.bonsaiSigned.operationId);
    assert.equal(k['bonsai-signed'].steps[0].txid, facts.bonsaiSigned.steps[0].txid, 'the same signed txid');
    assert.equal(k['bonsai-signed'].steps[0].exactBytesSha256, facts.bonsaiSigned.steps[0].exactBytesSha256, 'the same bytes');
    assert.deepEqual(k['bonsai-signed'].steps[0].attempts, [], 'never dispatched by recovery');
    assert.equal(seen.balance.bonsai.locked, facts.balance.bonsai.locked, 'both Bonsai reservations kept');
    // Automatic sends are only policy-approved retries of the previously dispatched step's
    // identical bytes, bounded by maxAttempts; never a first dispatch of anything else.
    const dispatched = facts.ordinaryDispatched.steps[0].exactBytesSha256;
    assert.ok(seen.sent.every(h => h === dispatched), `${label}: only the dispatched bytes are resent: ${J(seen.sent)}`);
    assert.ok(seen.sends <= (policy ? policy.rebroadcast.maxAttempts : 0), `${label}: ${seen.sends} automatic sends`);
    for (const kind of KINDS.filter(x => x !== 'ordinary-dispatched')) assert.deepEqual(k[kind].steps[0].attempts, [], `${label}: ${kind} not dispatched`);
    return k;
  };
  await step(`${mode}: offline reopen without saved IDs enumerates and identifies all five`, async () => {
    const seen = (await child({ ...W, action: 'inventory' })).result;
    expectInventory(seen, 'offline');
    return { recovery: seen.opened.recovery, kinds: seen.classified.map(c => [c.kind, c.state.phase, c.state.missing]) };
  });
  await step(`${mode}: online recovery with exact-byte rebroadcast: no first dispatch, rebuild or re-sign`, async () => {
    const seen = (await child({ ...W, action: 'inventory', recovery: retry, settleMs: 3000, recoverAgain: true })).result;
    expectInventory(seen, 'online', retry);
    assert.deepEqual(await rpc('getrawmempool', []), [facts.ordinaryDispatched.steps[0].txid], 'no duplicate or first dispatch');
    return { opened: seen.opened.recovery, later: seen.later,
      automaticSends: seen.sends, sentSha256: seen.sent,
      kinds: seen.classified.map(c => [c.kind, c.state.phase, c.state.steps[0].attempts, c.state.steps[0].retry]) };
  });
  let resolved;
  await step(`${mode}: resolve each from stored state: wait, resume artifact, sign reserved, broadcast signed, abandon unbuilt`, async () => {
    // Explicit resolution only: no automatic retry policy in this process.
    resolved = (await child({ ...W, action: 'resolve' })).result;
    const r = Object.fromEntries(resolved.done.map(d => [d.kind, d]));
    assert.deepEqual(Object.keys(r).sort(), KINDS, J(resolved.done.map(d => d.kind)));
    assert.equal(r['ordinary-dispatched'].sends, 0, 'no duplicate dispatch of the accepted payment');
    assert.equal(r['ordinary-exported'].artifactId, facts.ordinaryExported.artifactId, 'the same stored artifact');
    assert.equal(r['ordinary-exported'].exportSha256, facts.ordinaryExported.exportSha256, 'the same exported bytes');
    assert.equal(r['ordinary-exported'].sends, 1);
    assert.equal(r['bonsai-reserved'].reviewCommitment, facts.bonsaiReserved.reviewCommitment, 'signs the reviewed proposal');
    assert.equal(r['bonsai-reserved'].sends, 1);
    assert.equal(r['bonsai-signed'].sends, 1);
    assert.equal(r['bonsai-signed'].after.steps[0].txid, facts.bonsaiSigned.steps[0].txid, 'identical transaction');
    assert.equal(r['bonsai-signed'].after.steps[0].exactBytesSha256, facts.bonsaiSigned.steps[0].exactBytesSha256, 'identical bytes');
    assert.equal(r['ordinary-unbuilt'].abandoned, 'abandoned');
    assert.equal(r['ordinary-unbuilt'].sends, 0);
    assert.equal(resolved.sends, 3, 'exactly one dispatch per newly submitted payment');
    assert.equal(new Set(resolved.sent).size, 3, 'three distinct submissions');
    assert.ok(resolved.sent.includes(facts.bonsaiSigned.steps[0].exactBytesSha256), 'the signed bytes went out unchanged');
    for (const k of ['ordinary-exported', 'bonsai-reserved']) assert.ok(resolved.sent.includes(r[k].after.steps[0].exactBytesSha256), k);
    const mempool = new Set(await rpc('getrawmempool', []));
    for (const k of ['ordinary-dispatched', 'ordinary-exported', 'bonsai-reserved', 'bonsai-signed'])
      assert.ok(mempool.has(r[k].after.steps[0].txid), `${k} is in the mempool`);
    assert.equal(mempool.size, 4);
    return resolved.done.map(d => ({ kind: d.kind, sends: d.sends, phase: d.after.phase, txid: d.after.steps[0].txid,
      attempts: d.after.steps[0].attempts }));
  });
  await step(`${mode}: all mined or abandoned; balances and history agree with the fees paid`, async () => {
    await mine(1);
    const settled = (await child({ ...W, action: 'settle' })).result;
    const r = Object.fromEntries(resolved.done.map(d => [d.kind, d]));
    const mined = ['ordinary-dispatched', 'ordinary-exported', 'bonsai-reserved', 'bonsai-signed'].map(k => r[k].after.steps[0].txid);
    for (const txid of mined) assert.ok((await rpc('getrawtransaction', [txid, 1])).confirmations >= 1, `${txid} mined`);
    assert.equal(settled.sends, 0);
    for (const w of settled.waited) assert.ok(mined.includes(w.txid), J(w));
    const ops = Object.fromEntries(settled.operations.map(o => [o.operationId, o]));
    for (const k of KINDS) {
      const want = k === 'ordinary-unbuilt' ? 'abandoned' : 'complete';
      assert.equal(ops[r[k].operationId].phase, want, `${k}: ${J(ops[r[k].operationId])}`);
    }
    assert.ok(settled.operations.every(o => o.phase === 'complete' || o.phase === 'abandoned'), 'nothing left pending');
    const b = settled.balance;
    assert.equal(b.ironwood.locked, '0');
    assert.equal(b.bonsai.locked, '0');
    for (const txid of mined.slice(0, 2)) assert.ok(b.history.some(h => h.txid === txid && h.minedHeight), `history has ${txid}`);
    const fee = txid => {
      const pq = b.sentPq.find(e => e.txid === txid);
      if (pq) return BigInt(pq.totalFee);
      return BigInt(b.history.find(h => h.txid === txid).fee);
    };
    const fees = mined.reduce((sum, txid) => sum + fee(txid), 0n);
    assert.equal(pool(b), pool(funded) - fees, `self-payments: only fees left the wallet (${pool(funded)} - ${fees})`);
    const final = (await child({ ...W, action: 'inventory', recovery: retry, settleMs: 2000, recoverAgain: true })).result;
    assert.deepEqual(final.classified, [], 'a later reopen finds nothing pending');
    assert.equal(final.sends, 0);
    return { before: pool(funded).toString(), after: pool(b).toString(), fees: fees.toString(), waited: settled.waited,
      ironwood: b.ironwood, bonsai: { total: b.bonsai.total, locked: b.bonsai.locked } };
  });
}

try {
  const network = await defineNetwork({ identity: id, genesisHash, ...encodeNetworkParameters(PARAMETERS) });
  let light;
  for (let i = 0; ; i++) {
    try { light = await createLightClient(`http://127.0.0.1:${gPort}`, { network }); await light.getTip(); break; }
    catch (e) { if (i > 120) throw e; await delay(500); }
  }
  stack.useLight(light);
  await stack.tipSync();
  for (const mode of MODES) await scenario(mode);
} catch (e) {
  if (!steps.some(s => s.message === e.message)) {
    steps.push({ label: 'harness', outcome: 'FAIL', message: e.stack });
    console.log('HARNESS FAIL', e.stack);
  }
} finally {
  await stack.stop();
  writeFileSync(`${dir}/results.json`, J({ id, image: IMAGE, modes: MODES, steps }) + '\n');
  console.log(`Evidence: ${dir}/results.json`);
  process.exit(steps.length && steps.every(s => s.outcome !== 'FAIL') ? 0 : 1);
}
