// Opt-in local regtest regression for NU8 (needs a THS v1.9.3 launcher whose regtest
// activates NU8 after NU7 and after funding). Never point it at a public network.
// THS_BINARY=/absolute/path/to/ths node tests/integration/ths-nu8.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createLightClient, createWalletClient, defineNetwork, encodeNetworkParameters,
  getConsensusContext, resolveBirthday } from '@zcashlabs/zcash.js';

assert.ok(process.env.THS_BINARY, 'Set THS_BINARY to the local THS launcher');
const binary = resolve(process.env.THS_BINARY), exec = promisify(execFile);
const name = `nu8-sdk-${randomUUID().slice(0, 12)}`;
const output = resolve('.cache/ths-nu8', name);
await mkdir(output, { recursive: true });
const checks = [], evidence = { instance: name, node: process.version, checks };
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2);
const command = args => exec(binary, ['--name', name, ...args], { timeout: 180_000, maxBuffer: 2 * 1024 ** 2 });
let endpoints, launcher, exited, wallet, signer, binding, log, light, birthday;
async function check(label, run) {
  try {
    const result = await run();
    checks.push({ label, outcome: 'PASS', result });
    console.log(`PASS ${label}`);
    return result;
  } catch (error) {
    checks.push({ label, outcome: 'FAIL', code: error.code, message: error.message });
    throw error;
  }
}
async function rpc(method, params = []) {
  const response = await fetch(endpoints.rpc, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: name, method, params }), signal: AbortSignal.timeout(15_000) });
  assert.ok(response.ok);
  const data = await response.json();
  assert.ok(data.error == null, json(data.error));
  assert.ok(Object.hasOwn(data, 'result'), 'RPC response has no result');
  return data.result;
}
async function sync() {
  await command(['wait', '--timeout', '120']);
  const result = await wallet.sync({ signal: AbortSignal.timeout(60_000) });
  assert.equal(result.targetReached, true);
  return result;
}
async function mine(count) { await command(['mine', String(count), '--json']); }
async function fund(address, amount) {
  const key = randomUUID();
  const response = await fetch(`${endpoints.dashboard}/api/v1/faucet/address`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address, amount_zatoshi: amount, idempotency_key: key }),
    signal: AbortSignal.timeout(60_000),
  });
  let data = await response.json();
  assert.ok(response.ok, json(data));
  const deadline = Date.now() + 60_000;
  while (!['broadcast', 'confirmed'].includes(data.status)) {
    assert.notEqual(data.status, 'failed', json(data));
    assert.ok(Date.now() < deadline, `faucet did not broadcast: ${json(data)}`);
    await delay(250);
    const status = await fetch(`${endpoints.dashboard}/api/v1/faucet/address?idempotency_key=${key}`,
      { signal: AbortSignal.timeout(15_000) });
    assert.ok(status.ok);
    data = await status.json();
  }
  assert.match(data.txid, /^[0-9a-f]{64}$/);
  await mine(1);
  await sync();
  return data.txid;
}
const mnemonic = () => new TextEncoder().encode('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
const confirmations = { trusted: 3, untrusted: 3, allowZeroConfirmationShielding: false };
const NU7 = 0x77190ad9, NU8 = 0x42e13092;
const policy = (spendPools, changePool) => ({ transactionPolicy: { spendPools, transparent: 'disallow', changePool,
  feeRule: 'zip317-standard', confirmations, expiry: { kind: 'offset', blocks: 40 }, lockExpiryBlocks: 20,
  shieldingThreshold: 10000n, freshness: { mode: 'require-synced', maxLagBlocks: 0 } } });
const tipHeight = async () => (await rpc('getblockchaininfo')).blocks;
async function mineTo(height) { const tip = await tipHeight(); if (tip < height) await mine(height - tip); await sync(); }
async function rejects(run, codes) {
  try { await run(); } catch (error) {
    assert.ok(codes.includes(error.code), `expected ${codes.join('|')}, got ${error.code}: ${error.message}`);
    return error.code;
  }
  assert.fail(`expected ${codes.join('|')}, but it succeeded`);
}
try {
  await check('isolated manual Regtest startup', async () => {
    log = openSync(`${output}/ths.log`, 'w');
    launcher = spawn(binary, ['--name', name, 'start', '--no-open', '--no-auto-mine',
      '--port-offset', process.env.THS_PORT_OFFSET ?? '880'], { stdio: ['ignore', log, log] });
    exited = new Promise(resolve => {
      launcher.once('error', error => resolve({ error: error.message }));
      launcher.once('exit', (code, signal) => resolve({ code, signal }));
    });
    await command(['wait', '--timeout', '180']);
    endpoints = JSON.parse((await command(['endpoints', '--json'])).stdout);
    assert.equal(endpoints.network, 'regtest');
    for (const key of ['rpc', 'lightwalletd', 'dashboard']) {
      assert.equal(new URL(endpoints[key]).hostname, '127.0.0.1');
      assert.equal(new URL(endpoints[key]).protocol, 'http:');
    }
    evidence.endpoints = endpoints;
    return endpoints;
  });
  // The node's own schedule decides the heights; the document must match it exactly.
  const schedule = (await rpc('getblockchaininfo')).upgrades ?? {};
  const activation = branch => schedule[branch.toString(16).padStart(8, '0')]?.activationheight;
  const nu7Height = activation(NU7), nu8Height = activation(NU8);
  assert.ok(Number.isInteger(nu7Height) && Number.isInteger(nu8Height), `node schedule lacks NU7/NU8: ${json(schedule)}`);
  assert.ok(nu8Height > nu7Height, 'NU8 must activate after NU7');
  assert.ok(nu8Height >= (await tipHeight()) + 20, 'NU8 must activate after the funding phase (need >= tip + 20)');
  evidence.schedule = { nu7Height, nu8Height };
  const network = await defineNetwork({ identity: name, genesisHash: await rpc('getblockhash', [0]),
    ...encodeNetworkParameters({ encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1,
      Canopy: 1, Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: nu7Height, Nu8: nu8Height }) });
  await check('pre-activation NU7 consensus and lightwalletd handshake', async () => {
    const chain = await rpc('getblockchaininfo');
    assert.equal(getConsensusContext({ network, targetHeight: chain.blocks + 1 }).branchId, NU7);
    assert.equal(getConsensusContext({ network, targetHeight: nu8Height }).branchId, NU8);
    assert.equal(chain.consensus.nextblock, '77190ad9');
    light = await createLightClient(endpoints.lightwalletd, { network, transportOptions: { timeoutMs: 15_000 } });
    const tip = await light.getTip();
    assert.equal(tip.height, chain.blocks);
    return tip;
  });
  const options = { network, storage: { kind: 'memory' }, confirmations, transportOptions: { timeoutMs: 15_000 } };
  let accountId, ironwood, sapling, deposits = [];
  await check('wallet, account and pre-activation receipts (Ironwood and Sapling)', async () => {
    wallet = await createWalletClient(endpoints.lightwalletd, options);
    await sync();
    const created = await wallet.accounts.create({ mnemonic: mnemonic() });
    accountId = created.account.id;
    signer = created.signer;
    birthday = await resolveBirthday({ light, firstScanHeight: created.account.birthdayHeight });
    binding = await wallet.accounts.attachSigner({ accountId, signer });
    assert.equal(binding.state, 'ready');
    await sync();
    ironwood = await wallet.addresses.next({ accountId,
      request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } });
    sapling = await wallet.addresses.next({ accountId,
      request: { format: 'unified', transparent: 'omit', sapling: 'require', ironwood: 'omit' } });
    deposits.push(await fund(ironwood.address, 2_000_000), await fund(sapling.address, 1_000_000));
    await mine(4); await sync();
    assert.ok(await tipHeight() < nu8Height - 2, 'funding crossed activation; raise the NU8 height');
    const balance = await wallet.getBalance({ accountId });
    assert.equal(balance.amounts.ironwood.spendable, 2_000_000n);
    assert.equal(balance.amounts.sapling.spendable, 1_000_000n);
    return { deposits, balance };
  });
  let straddling;
  await check('proposal made before activation is not executed after it', async () => {
    const recipient = await wallet.addresses.next({ accountId, request: { format: 'transparent' } });
    straddling = await wallet.propose({ accountId, to: recipient.address, amount: 50_000n, idempotencyKey: 'nu8-straddle' });
    await mineTo(nu8Height);
    const chain = await rpc('getblockchaininfo');
    assert.equal(chain.consensus.chaintip, '42e13092');
    const code = await rejects(() => wallet.send({ proposal: straddling }),
      ['PAYMENT_BLOCKED', 'STALE_PROPOSAL', 'TRANSACTION_EXPIRED']);
    await wallet.operations.abandon({ operationId: straddling.operationId }).catch(() => {});
    const rebuilt = await wallet.send({ accountId, to: recipient.address, amount: 50_000n,
      idempotencyKey: 'nu8-straddle-rebuilt', signal: AbortSignal.timeout(180_000) });
    const sent = await rebuilt.snapshot();
    const txid = sent.steps[0].txid;
    await mine(3); await sync();
    await rebuilt.wait({ confirmations: 3, timeoutMs: 30_000 });
    assert.ok((await rpc('getrawtransaction', [txid, 1])).confirmations >= 3);
    return { blockedWith: code, txid };
  });
  await check('post-activation receipt and Ironwood send', async () => {
    const txid = await fund(ironwood.address, 300_000);
    await mine(4); await sync();
    const history = await wallet.getHistory({ accountId });
    assert.equal(history.items.filter(item => item.txid === txid).length, 1);
    const recipient = await wallet.addresses.next({ accountId, request: { format: 'transparent' } });
    const pending = await wallet.send({ accountId, to: recipient.address, amount: 70_000n,
      idempotencyKey: 'nu8-send', signal: AbortSignal.timeout(180_000) });
    const sent = (await pending.snapshot()).steps[0].txid;
    await mine(3); await sync();
    await pending.wait({ confirmations: 3, timeoutMs: 30_000 });
    const tx = await rpc('getrawtransaction', [sent, 1]);
    return { received: txid, sent, version: tx.version };
  });
  await check('ZIP 219 refuses Sapling deposits after activation, allows withdrawals', async () => {
    // Each row imports the same mnemonic into its own wallet, opened for that row and
    // closed after it: memory wallets in one process share the runtime's storage budget.
    const results = {};
    for (const [label, spendPools, changePool, to, expectRefusal] of [
      ['Ironwood change to Sapling', ['ironwood'], 'sapling', ironwood.address, true],
      ['Ironwood payment to Sapling', ['ironwood'], 'ironwood', sapling.address, true],
      ['Sapling to Sapling', ['sapling'], 'sapling', sapling.address, false],
      // Change for an Ironwood payment goes to Ironwood (the backend's choice); a policy
      // naming another change pool is refused, as before NU8.
      ['Sapling to Ironwood', ['sapling'], 'ironwood', ironwood.address, false],
    ]) {
      const client = await createWalletClient(endpoints.lightwalletd, { ...options, ...policy(spendPools, changePool) });
      try {
        const imported = await client.accounts.import({ mnemonic: mnemonic(), accountIndex: 0, birthday });
        try {
          await client.sync({ signal: AbortSignal.timeout(120_000) });
          const request = { accountId: imported.account.id, to, amount: 20_000n, idempotencyKey: `zip219-${label}` };
          if (expectRefusal) results[label] = await rejects(() => client.propose(request), ['UNSUPPORTED_POOL']);
          else {
            const proposal = await client.propose(request);
            await client.operations.abandon({ operationId: proposal.operationId });
            results[label] = 'allowed';
          }
        } finally { await imported.signer.dispose(); }
      } finally { await client.close(); }
    }
    return results;
  });
  await check('reorg across the activation height', async () => {
    const before = await rpc('getblockchaininfo');
    const depth = before.blocks - nu8Height + 2;
    const prior = (await wallet.getBalance({ accountId })).amounts;
    // A node returns a replaced chain's transactions to its mempool; THS's reorg discards
    // them. Save every non-coinbase transaction of the replaced blocks and replay them block
    // by block, one new block each, so the commitment trees reach the same roots and each
    // transaction's anchor exists again, as a real reorg would leave them.
    const fork = before.blocks - depth + 1;
    const replaced = [];
    for (let height = fork; height <= before.blocks; height++) {
      const block = await rpc('getblock', [await rpc('getblockhash', [height]), 1]);
      const txs = [];
      for (const txid of block.tx.slice(1)) txs.push([txid, await rpc('getrawtransaction', [txid, 0])]);
      replaced.push(txs);
    }
    await command(['reorg', '--depth', String(depth), '--json']);
    const after = await rpc('getblockchaininfo');
    assert.ok(after.blocks >= before.blocks);
    for (const txs of replaced.filter(block => block.length)) {
      for (const [txid, hex] of txs) {
        const present = await rpc('getrawtransaction', [txid, 1]).then(() => true, () => false);
        if (!present) await rpc('sendrawtransaction', [hex]);
      }
      await mine(1);
    }
    await sync();
    const history = await wallet.getHistory({ accountId });
    for (const txid of deposits) assert.ok(history.items.some(item => item.txid === txid && item.minedHeight !== null));
    await mine(4); await sync();
    return { depth, prior, replayed: replaced.flat().map(([txid]) => txid), after: (await wallet.getBalance({ accountId })).amounts };
  });
  await check('mnemonic and saved birthday recover the same confirmed payments after wallet close', async () => {
    const prior = await wallet.getHistory({ accountId });
    const priorAmounts = (await wallet.getBalance({ accountId })).amounts;
    await binding.dispose(); binding = undefined;
    await wallet.close(); wallet = undefined;
    await signer.dispose(); signer = undefined;
    wallet = await createWalletClient(endpoints.lightwalletd, options);
    const recovered = await wallet.accounts.import({ mnemonic: mnemonic(), accountIndex: 0, birthday });
    signer = recovered.signer;
    await sync();
    const after = await wallet.getHistory({ accountId: recovered.account.id });
    assert.deepEqual((await wallet.getBalance({ accountId: recovered.account.id })).amounts, priorAmounts);
    assert.deepEqual(after.items.filter(x => x.minedHeight !== null).map(x => x.txid).sort(),
      prior.items.filter(x => x.minedHeight !== null).map(x => x.txid).sort());
    return { confirmedTransactions: after.items.filter(x => x.minedHeight !== null).length };
  });
} catch (error) {
  evidence.error = { code: error.code, message: error.message, stack: error.stack };
  process.exitCode = 1;
  console.error(error);
} finally {
  try {
    try { await binding?.dispose(); }
    finally {
      try { await wallet?.close(); }
      finally { await signer?.dispose(); }
    }
  } catch (error) { evidence.walletCleanupError = error.message; process.exitCode = 1; }
  try {
    await check('owned THS resources are removed', async () => {
      await command(['stop']);
      if (exited) assert.equal((await Promise.race([
        exited, delay(20_000, undefined, { ref: false }).then(() => ({ timeout: true })),
      ])).code, 0);
      for (const kind of ['container', 'network', 'volume']) {
        const args = [kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '--format', kind === 'container' ? '{{.Names}}' : '{{.Name}}'];
        const { stdout } = await exec('docker', args, { timeout: 15_000 });
        assert.ok(!stdout.split('\n').some(line => line.includes(name)), `leaked ${kind}`);
      }
      return { resourcesRemaining: 0 };
    });
  } catch (error) { evidence.cleanupError = error.message; process.exitCode = 1; }
  finally {
    if (launcher && launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGINT');
    if (log !== undefined) closeSync(log);
  }
  await writeFile(`${output}/results.json`, json(evidence) + '\n');
  console.log(`Evidence: ${output}/results.json`);
}
