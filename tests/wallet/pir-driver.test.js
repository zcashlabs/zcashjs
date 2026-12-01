// #88: the host side of the poll-driven PIR bridge.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runPirTask } from '../../dist/src/wallet/pir.js';

const session = steps => {
  const calls = { step: [], cancel: [] };
  return { calls, pir: {
    step: async args => { calls.step.push(args); return steps.shift()(args); },
    cancel: async args => { calls.cancel.push(args); },
  } };
};
const request = (id, extra = {}) => ({ id, method: 'GET', url: `https://pir.example/${id}`, body: '', maxBytes: 16, ...extra });

test('requests in one step are fetched together and answered by id (#88)', async () => {
  let inFlight = 0, peak = 0;
  const fetch = async (url, init) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 10));
    inFlight--;
    if (url.endsWith('/2')) return new Response(null, { status: 503 });
    if (url.endsWith('/3')) { assert.equal(init.method, 'POST'); assert.deepEqual([...new Uint8Array(init.body)], [0xab]); }
    return new Response(new Uint8Array([1, 2, 3]));
  };
  const s = session([() => ({ task: 7, done: { state: 'mined', height: 9 } })]);
  const first = { task: 7, requests: [request(1), request(2), request(3, { method: 'POST', body: 'ab' })] };
  assert.deepEqual(await runPirTask(s, first, { fetch }), { state: 'mined', height: 9 });
  assert.equal(peak, 3, 'fetched in parallel');
  assert.deepEqual(s.calls.step[0].answers, [{ id: 1, body: '010203' }, { id: 2, status: 503 }, { id: 3, body: '010203' }]);
  assert.equal(s.calls.cancel.length, 0);
});

test('an oversized response or an abort cancels the task (#88)', async () => {
  const big = session([]);
  await assert.rejects(runPirTask(big, { task: 1, requests: [request(1, { maxBytes: 2 })] },
    { fetch: async () => new Response(new Uint8Array(5)) }), { code: 'RESOURCE_LIMIT' });
  assert.deepEqual(big.calls.cancel, [{ task: 1 }]);
  const controller = new AbortController();
  const aborted = session([]);
  const fetch = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const run = runPirTask(aborted, { task: 2, requests: [request(1)] }, { fetch, signal: controller.signal });
  controller.abort();
  await assert.rejects(run, { code: 'ABORTED' });
  assert.deepEqual(aborted.calls.cancel, [{ task: 2 }]);
  // Plain-HTTP or malformed requests from the engine are refused.
  await assert.rejects(runPirTask(session([]), { task: 3, requests: [request(1, { url: 'http://x' })] },
    { fetch: async () => new Response('') }), { code: 'PROTOCOL_MISMATCH' });
});
