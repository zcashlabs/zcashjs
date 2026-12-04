// #122: a trapped engine thread fails the whole engine instead of leaving calls waiting.
import assert from 'node:assert/strict';
import test from 'node:test';
import { failureLatch } from '../../packages/voting/engine/failure.js';

test('a trapped engine fails waiting and later calls (#122)', async () => {
  const latch = failureLatch();
  latch.check();
  const waiting = latch.guard(new Promise(() => {})); // a call whose thread died
  const settled = latch.guard(Promise.resolve('done'));
  assert.equal(await settled, 'done');
  latch.trip(new WebAssembly.RuntimeError('unreachable'));
  // The trap's text is the cause, not the message (#332).
  await assert.rejects(waiting, error => error.code === 'WORKER_CRASHED' && /unreachable/.test(error.cause.message)
    && /create a new one/.test(error.message) && !/unreachable/.test(error.message));
  assert.throws(() => latch.check(), { code: 'WORKER_CRASHED' });
  latch.trip(new Error('second'));
  assert.match(latch.failure.cause.message, /unreachable/, 'the first failure is kept');
});
