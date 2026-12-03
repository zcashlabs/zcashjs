// Runs inside the simulated React Native environment (see simulated.check.js): no
// native call that can wait behind other work blocks the JavaScript thread (#281).
// A FIFO stands in for a slow file: the native side reads it until this script writes,
// so a busy owner thread and a slow file read are deterministic. A call that wrongly
// blocked the JS thread would never let the script write, and the run would time out.
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const check = (ok, label) => { if (!ok) throw Error(label); };
const glue = await import('../../dist/src/runtime/native-glue.mjs');
const transport = globalThis.__zakuraNative;
// SHA-256("abc"): what the FIFO delivers.
const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const params = new TextEncoder().encode('{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,'
  + '"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}');
const genesis = new Uint8Array(32).fill(3);

const scratch = mkdtempSync(join(tmpdir(), 'zcash-rn-owner-'));
const fifo = join(scratch, 'slow.params');
execFileSync('mkfifo', [fifo]);
// The FIFO's writing end opens once the native reader is waiting on it.
const release = () => { const fd = openSync(fifo, 'w'); writeSync(fd, 'abc'); closeSync(fd); };
// One string argument in the native wire encoding (tag 2, u32 LE length, UTF-8).
const stringArg = text => {
  const bytes = new TextEncoder().encode(text), out = new Uint8Array(5 + bytes.length);
  out[0] = 2; new DataView(out.buffer).setUint32(1, bytes.length, true); out.set(bytes, 5);
  return out;
};
const tracked = promise => {
  check(promise instanceof Promise, 'a pending call answers with a Promise');
  const state = { settled: false, promise };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
};
// The event loop still runs: a timer fires while the calls wait.
const tick = () => new Promise(resolve => setTimeout(() => resolve(true), 20));
const outcome = promise => promise.then(value => ({ value }), error => ({ error }));

const results = {};
const runtimeId = transport.createRuntime();
try {
  const runtime = glue.initializeNativeWalletRuntime(glue.createRuntimeBindings(transport, runtimeId));
  // Occupy the owner thread: it runs stateless calls too, and this read waits for the FIFO.
  let busy = transport.start(runtimeId, 'file_sha256', stringArg(fifo));
  const opening = tracked(runtime.openMemory('zcash-js-network/1', params, genesis));
  const describe = tracked(runtime.signers.describe(1));
  const capabilities = tracked(runtime.signers.capabilities(1));
  check(await tick(), 'timer');
  check(!opening.settled && !describe.settled && !capabilities.settled, 'owner calls wait behind the busy owner');
  release();
  await busy;
  const storage = await opening.promise;
  check(Number.isInteger(storage.generation), 'storage opened');
  check(typeof (await outcome(describe.promise)).error === 'string', 'unknown signer refused');
  check(typeof (await outcome(capabilities.promise)).error === 'string', 'unknown signer refused');

  // Wallet calls, storage checks and close behind a busy owner.
  const views = glue.viewsForStorage(storage);
  busy = transport.start(runtimeId, 'file_sha256', stringArg(fifo));
  const list = tracked(views.call(views.generation, views.instance, 'account_list', {}));
  const unbind = tracked(storage.unbindSigner(1, '00000000-0000-4000-8000-000000000000'));
  check(await tick(), 'timer');
  check(!list.settled && !unbind.settled, 'wallet calls wait behind the busy owner');
  release();
  await busy;
  check(Array.isArray(await list.promise), 'account list');
  check(typeof (await outcome(unbind.promise)).error === 'string', 'unknown signer refused');
  busy = transport.start(runtimeId, 'file_sha256', stringArg(fifo));
  const closing = tracked(views.close(views.generation, views.instance));
  check(await tick(), 'timer');
  check(!closing.settled, 'close waits behind the busy owner');
  release();
  await busy;
  await closing.promise;
  results.owner = true;

  // Proving-parameter and file calls run on the native file thread.
  const files = glue.createStatelessBindings(transport);
  const hashing = tracked(files.file_sha256(fifo));
  check(await tick(), 'timer');
  check(!hashing.settled, 'file hash waits for the file');
  release();
  check(await hashing.promise === ABC, 'file hash');
  const loading = tracked(files.proving_load(fifo, ABC, 3));
  check(await tick(), 'timer');
  check(!loading.settled, 'parameter load waits for the file');
  release();
  const token = await loading.promise;
  check(new TextDecoder().decode(token.subarray(0, 8)) === 'ZBPARAM1', 'parameter token');
  results.files = true;
} finally {
  transport.destroyRuntime(runtimeId);
  globalThis.__zakuraNativeClose?.();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(JSON.stringify(results));
