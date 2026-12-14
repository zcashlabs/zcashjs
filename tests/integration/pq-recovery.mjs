// Opt-in local regtest (#459 B4): persistent Node recovery of PQ payments across real process
// kills (SIGKILL, not orderly closes), on the same stack as pq-roundtrip.mjs. Every wallet runs in
// a child process (pq-recovery-child.mjs) that announces its commit point and is killed there:
//   1. after the reservation commit (propose)
//   2. after the signed-store commit (sign, no broadcast)
//   3. after the attempt commit, before any byte reaches the server: automatic recovery must
//      send nothing; explicit submission sends the same bytes
//   4. after the server received the transaction, before the wallet recorded the reply: the
//      reopened wallet keeps an uncertain attempt with the same txid, resolved by observation
// then ordinary (policy-funded) restart parity (#455), from the Ironwood funds received above:
//   6. a keyed, unbuilt ordinary proposal after the revision moved on: STALE_PROPOSAL (I5)
//   7. SIGKILL after an ordinary external-signing export; the reopened wallet resumes the same
//      artifact through operations.artifact and finishes it (I6)
//   8. an ordinary dispatch that failed in transport (nothing reached the server); a reopen with
//      configured rebroadcast retries the identical bytes, while one interrupted before dispatch
//      is never sent automatically (I4)
// plus backfill: a wallet whose pending Bonsai payment was made by the pre-#459 SDK
// (LEGACY_SDK) is discovered on open and submitted through the journal.
// At every point an offline reopen (no sync) lists the operation, its reservation and txid.
//
// ZAKURAD=... PQ_SIGNER=... LEGACY_SDK=/path/to/pre-459/dist/src/index.js node tests/integration/pq-recovery.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createLightClient, defineNetwork, encodeNetworkParameters } from '@zcashlabs/zcash.js';
import { IMAGE, J, NU8, PARAMETERS, startStack } from './pq-stack.mjs';

const ZAKURAD = process.env.ZAKURAD, SIGNER = process.env.PQ_SIGNER, LEGACY = process.env.LEGACY_SDK;
assert.ok(ZAKURAD && SIGNER, 'Set ZAKURAD and PQ_SIGNER');
const SDK = fileURLToPath(new URL('../../dist/src/index.js', import.meta.url));
const CHILD = fileURLToPath(new URL('./pq-recovery-child.mjs', import.meta.url));
const id = `pq-recovery-${Date.now().toString(36)}`;
const dir = resolve(process.env.EVIDENCE_DIR ?? '.cache/pq-recovery', id);
mkdirSync(dir, { recursive: true });
const PHRASE_W = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const PHRASE_D = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above';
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
const stack = await startStack({ dir, label: 'pq-recovery', zakurad: ZAKURAD, signer: SIGNER });
const { rpc, mine } = stack;
let light, genesisHash = stack.genesisHash, children = 0;
const gPort = stack.grpc.split(':')[1];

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
  const network = await defineNetwork({ identity: id, genesisHash, ...encodeNetworkParameters(PARAMETERS) });
  for (let i = 0; ; i++) {
    try { light = await createLightClient(`http://127.0.0.1:${gPort}`, { network }); await light.getTip(); break; }
    catch (e) { if (i > 120) throw e; await delay(500); }
  }
  stack.useLight(light);
  const tipSync = stack.tipSync;
  await tipSync();
  const W = { path: `${dir}/wallet-w`, phrase: PHRASE_W };
  const D = { path: `${dir}/wallet-d`, phrase: PHRASE_D };
  const fund = stack.fund;
  const offline = op => child({ ...W, action: 'inspect' }).then(r => {
    const found = r.result.operations.find(o => o.operationId === op);
    assert.ok(found, `offline reopen lists ${op}`);
    return { ...r.result, found };
  });

  const w = (await child({ ...W, action: 'init' })).result;
  const d = LEGACY ? (await child({ ...D, sdk: LEGACY, legacy: true, action: 'init' })).result : null;
  await step('fund W twice and D once (legacy coinbase -> PQ outputs)', async () => {
    const txids = [await fund(w.bonsai, 3_000_000, 'w1'), await fund(w.bonsai, 3_000_000, 'w2'), await fund(w.bonsai, 3_000_000, 'w3')];
    if (d) txids.push(await fund(d.bonsai, 2_000_000, 'd1'));
    await mine(2);
    const found = (await child({ ...W, action: 'discover' })).result;
    assert.equal(found.balance.coverage, 'complete', J(found));
    assert.equal(found.balance.total, '9000000');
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
  await step('5. caller abort while the attempt commits, before the broadcaster; recovery sends nothing until explicit submission', async () => {
    const made = (await child({ ...W, action: 'propose-sign', to: w.ironwood, amount: '1000000', key: `${id}-5` })).result;
    const op5 = made.operationId, txid5 = made.state.steps[0].txid;
    const aborted = (await child({ ...W, action: 'broadcast', operationId: op5 }, { hook: 'abort-after-commit' })).result;
    assert.match(aborted.out, /^ABORTED/);
    assert.equal(aborted.sends, 0, 'the broadcaster never ran');
    assert.deepEqual(aborted.state.steps[0].attempts.map(a => [a.outcome, a.diagnosticCode]), [['unknown', 'INTERRUPTED']],
      'recorded as interrupted, never as a dispatch');
    assert.equal((await rpc('getrawmempool', [])).includes(txid5), false);
    const recovery = { mode: 'online', timeoutMs: 20_000, rebroadcast: { mode: 'previously-dispatched', maxAttempts: 3, minIntervalMs: 1 } };
    const reopened = (await child({ ...W, action: 'inspect', recovery, settleMs: 3000 }, { hook: 'count' })).result;
    const found = reopened.after.find(o => o.operationId === op5);
    assert.equal(reopened.sends, 0, 'zero automatic sends');
    assert.deepEqual(found.steps[0].attempts.map(a => [a.outcome, a.diagnosticCode]), [['unknown', 'INTERRUPTED']]);
    assert.equal((await rpc('getrawmempool', [])).includes(txid5), false);
    const explicit = (await child({ ...W, action: 'broadcast', operationId: op5 }, { hook: 'count' })).result;
    assert.equal(explicit.sends, 1);
    assert.equal(explicit.state.steps[0].txid, txid5);
    assert.equal(explicit.state.steps[0].exactBytesSha256, made.state.steps[0].exactBytesSha256, 'identical bytes');
    await mine(1);
    const observed = (await child({ ...W, action: 'observe', operationId: op5 })).result;
    assert.equal(observed.done.txid, txid5);
    return { aborted: aborted.out.slice(0, 40), attempts: found.steps[0].attempts, recoverySends: reopened.sends,
      explicit: explicit.state.steps[0].attempts, mined: observed.done };
  });
  const retry = minIntervalMs => ({ mode: 'online', timeoutMs: 20_000,
    rebroadcast: { mode: 'previously-dispatched', maxAttempts: 3, minIntervalMs } });
  await step('6. a keyed unbuilt ordinary proposal from an older revision asks for a renewed review (I5)', async () => {
    await tipSync();
    const r = (await child({ ...W, action: 'ordinary-stale', to: w.ironwood, amount: '200000', key: `${id}-6` })).result;
    assert.equal(r.sameOnReplay, true, 'a current replay returns the same proposal');
    assert.equal(r.stale.code, 'STALE_PROPOSAL', J(r));
    assert.equal(r.stale.recovery, 'review-new-proposal');
    assert.equal(r.stale.operationId, r.operationId, 'the error names the retained operation');
    assert.equal(r.abandoned, 'abandoned', 'renewal is explicit: abandon it');
    return r;
  });
  await step('7. SIGKILL after an ordinary external-signing export; reopen resumes the same artifact (I6)', async () => {
    const killed = await child({ ...W, action: 'ordinary-export', to: w.ironwood, amount: '200000', key: `${id}-7` }, { kill: true });
    const op7 = killed.at.operationId;
    const resumed = (await child({ ...W, action: 'ordinary-resume', operationId: op7 }, { hook: 'count' })).result;
    assert.equal(resumed.artifactId, killed.at.artifactId, 'the same stored artifact');
    assert.equal(resumed.exportSha256, killed.at.exportSha256, 'the same exported bytes');
    assert.equal(resumed.sends, 0, 'resuming sends nothing');
    assert.equal(resumed.done.authorizationComplete, true);
    assert.equal(resumed.state.phase, 'ready', J(resumed.state));
    const sent = (await child({ ...W, action: 'broadcast', operationId: op7 }, { hook: 'count' })).result;
    assert.equal(sent.sends, 1);
    await mine(1);
    const observed = (await child({ ...W, action: 'observe', operationId: op7 })).result;
    assert.equal(observed.done.txid, resumed.state.steps[0].txid);
    return { killedAt: killed.at, resumed: { artifactId: resumed.artifactId, done: resumed.done }, mined: observed.done };
  });
  await step('8. ordinary restart retry: only previously dispatched identical bytes, never a first dispatch (I4)', async () => {
    // Dispatched: the broadcaster ran and failed in transport; nothing reached the server.
    const dropped = (await child({ ...W, action: 'ordinary-send', to: w.ironwood, amount: '200000', key: `${id}-8a` }, { hook: 'drop' })).result;
    const op8 = dropped.operationId, txid8 = dropped.state.steps[0].txid;
    assert.ok(txid8, J(dropped));
    assert.deepEqual(dropped.state.steps[0].attempts.map(a => a.outcome), ['unknown'], J(dropped.state));
    assert.equal((await rpc('getrawmempool', [])).includes(txid8), false);
    // Undispatched: killed between the attempt commit and the broadcaster.
    const blocked = await child({ ...W, action: 'ordinary-send', to: w.ironwood, amount: '200000', key: `${id}-8b` }, { kill: true, hook: 'block' });
    // A realistic interval elapses while the wallet is closed; the reopen honours it at open.
    await delay(2_500);
    const reopened = (await child({ ...W, action: 'recover', recovery: retry(2_000) }, { hook: 'count' })).result;
    const found = reopened.operations.find(o => o.operationId === op8);
    const other = reopened.operations.find(o => o.operationId !== op8 && o.phase !== 'complete' && !o.pq && o.steps[0].attempts.some(a => a.diagnosticCode === 'INTERRUPTED'));
    assert.ok(other, 'the interrupted operation is kept for explicit submission');
    // I4 by bytes, not by count or timing: startup resends the dispatched step at least once; every
    // send (at open or in the later pass) is its identical bytes; the interrupted step is never sent.
    const dispatched = dropped.state.steps[0].exactBytesSha256, interrupted = other.steps[0].exactBytesSha256;
    assert.ok(dispatched && interrupted && dispatched !== interrupted, J({ dispatched, interrupted }));
    assert.ok(reopened.opened.sends >= 1, `startup retried the dispatched step: ${J(reopened)}`);
    assert.equal(reopened.sent.length, reopened.sends, J(reopened.sent));
    assert.ok(!reopened.sent.some(s => s.exactBytesSha256 === interrupted), `the interrupted step was sent: ${J(reopened.sent)}`);
    assert.deepEqual(reopened.sent.filter(s => s.exactBytesSha256 !== dispatched), [], `only the dispatched step's identical bytes: ${J({ dispatched, interrupted, sent: reopened.sent })}`);
    assert.equal(found.steps[0].txid, txid8, 'identical transaction');
    assert.equal(found.steps[0].exactBytesSha256, dropped.state.steps[0].exactBytesSha256, 'identical bytes');
    assert.ok((await rpc('getrawmempool', [])).includes(txid8), 'the server has the retried bytes');
    assert.equal((await rpc('getrawmempool', [])).includes(other.steps[0].txid), false, 'no automatic first dispatch');
    const explicit = (await child({ ...W, action: 'broadcast', operationId: other.operationId }, { hook: 'count' })).result;
    assert.equal(explicit.sends, 1);
    await mine(1);
    const observed = (await child({ ...W, action: 'observe', operationId: op8 })).result;
    assert.equal(observed.done.txid, txid8);
    return { dropped: dropped.state.steps[0].attempts, killedAt: blocked.at?.point, opened: reopened.opened.recovery,
      later: reopened.later, attempts: found.steps[0].attempts, interrupted: other.steps[0].attempts, mined: observed.done,
      sends: { dispatched: { txid: txid8, exactBytesSha256: dispatched }, interrupted: { txid: other.steps[0].txid, exactBytesSha256: interrupted },
        atOpen: reopened.opened.sends, sent: reopened.sent.map(x => ({ ...x, step: x.exactBytesSha256 === dispatched ? 'dispatched' : x.exactBytesSha256 === interrupted ? 'interrupted' : 'other' })) } };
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
  await stack.stop();
  writeFileSync(`${dir}/results.json`, J({ id, image: IMAGE, legacySdk: LEGACY ?? null, steps }) + '\n');
  console.log(`Evidence: ${dir}/results.json`);
  process.exit(steps.length && steps.every(s => s.outcome !== 'FAIL') ? 0 : 1);
}
