import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { buildRoot as build } from '../support/paths.js';

const { syncBonsaiReceive, readBonsaiReceive } = await import(pathToFileURL(build + '/src/wallet/bonsai-receive.js'));
const { pqTransparentUnsupportedMessage } = await import(pathToFileURL(build + '/src/clients/light-server-observation.js'));

const block = (height) => ({ height, hash: 'aa'.repeat(32), prevHash: 'bb'.repeat(32) });
function source(support, log) {
  return {
    async info() { log.push('info'); return { pqTransparentSupport: support, chainName: 'regtest' }; },
    async block(h) { log.push(`block:${h}`); return block(h); },
    async blockRange(s, e) { log.push(`range:${s}:${e}`); return [block(s)]; },
    async addressTransactions(a, s, e) { log.push(`taddr:${a}:${s}:${e}`); return [{ height: s, data: '00' }]; },
  };
}

test('a server without PQ support is refused before any receiver is sent', async () => {
  const log = [];
  let called = false;
  await assert.rejects(
    syncBonsaiReceive(source(false, log), () => { called = true; return '{}'; }, 'acct'),
    (e) => e.code === 'METHOD_NOT_SUPPORTED' && e.message === pqTransparentUnsupportedMessage,
  );
  assert.deepEqual(log, ['info']);
  assert.equal(called, false);
});

test('fetches exactly the requests native discovery lists, then returns balance and history', async () => {
  const log = [];
  const inputs = [];
  const replies = [
    { status: 'needs', requests: [{ id: 'block:9', method: 'getBlock', height: 9 }] },
    { status: 'needs', requests: [{ id: 'taddr:tu1x:5:9', method: 'getTaddressTransactions', address: 'tu1x', start: 5, end: 9 }] },
    { status: 'complete', balance: { tipHeight: 9, tipHash: 'aa', spendable: '7', locked: '0', pending: '3', total: '10' },
      history: [{ txid: 'ff', outputIndex: 0, keyIndex: 0, value: '7', minedHeight: 6, spentBy: null }] },
  ];
  const result = await syncBonsaiReceive(source(true, log), (op, input) => {
    assert.equal(op, 'sync');
    inputs.push(JSON.parse(input));
    return JSON.stringify(replies.shift());
  }, 'acct');
  assert.deepEqual(log, ['info', 'block:9', 'taddr:tu1x:5:9']);
  assert.equal(inputs.length, 3);
  assert.deepEqual(Object.keys(inputs[2].replies).sort(), ['block:9', 'info', 'taddr:tu1x:5:9']);
  assert.equal(result.status, 'complete');
  assert.equal(result.balance.total, 10n);
  assert.equal(result.balance.spendable, 7n);
  assert.equal(result.history[0].value, 7n);
  assert.equal(result.history[0].spentBy, null);
});

test('a request asked again after being answered is a protocol error, not a loop', async () => {
  const again = JSON.stringify({ status: 'needs', requests: [{ id: 'block:9', method: 'getBlock', height: 9 }] });
  await assert.rejects(syncBonsaiReceive(source(true, []), () => again, 'acct'), (e) => e.code === 'PROTOCOL_MISMATCH');
});

test('provision and stored reads pass through', async () => {
  const p = await syncBonsaiReceive(source(true, []), () => '{"status":"provision","start":0,"end":20}', 'acct');
  assert.deepEqual(p, { status: 'provision', start: 0, end: 20 });
  const r = await readBonsaiReceive(() => '{"balance":null,"history":[]}', 'acct');
  assert.deepEqual(r, { balance: null, history: [] });
});
