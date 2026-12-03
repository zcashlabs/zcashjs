import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeBindings, createStatelessBindings } from '../../bindings/crates/native/js/bindings.mjs';

// The native binding shim wipes each encoded argument buffer once the call has it, and
// copies the caller's bytes (a seed, mnemonic or storage key) only into that buffer (#285).
test('encoded arguments are zeroed after every call, the caller\'s bytes left alone', async () => {
  const seen = [];
  const ok = Uint8Array.of(0, 0);
  const record = args => seen.push({ args, copy: args.slice() });
  let failure;
  const transport = {
    call(_runtime, _name, args) { record(args); return ok; },
    start(_runtime, _name, args) {
      record(args);
      if (failure === 'throw') throw Error('start failed');
      return failure === 'reject' ? Promise.reject(Error('call failed')) : Promise.resolve(ok);
    },
    createRuntime: () => 1,
    destroyRuntime() {},
  };
  const secret = Uint8Array.of(9, 9, 9);
  const runtime = createRuntimeBindings(transport, 1);
  await runtime.views_seed_call(1, 'seed', secret);
  runtime.storage_binding(1);
  createStatelessBindings(transport).sha256(secret);
  failure = 'throw';
  assert.throws(() => runtime.views_seed_call(1, 'seed', secret), /start failed/);
  failure = 'reject';
  await assert.rejects(runtime.views_seed_call(1, 'seed', secret), /call failed/);
  assert.equal(seen.length, 5);
  for (const { args, copy } of seen) {
    assert.ok(copy.length > 0 && copy.some(byte => byte !== 0), 'the native side saw the arguments');
    assert.ok(args.every(byte => byte === 0), 'and they were wiped after');
  }
  assert.deepEqual([...secret], [9, 9, 9]);
});
