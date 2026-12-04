import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { anySignal, timeoutSignal } = await import('../../dist/src/abort.js');

test('fallback anySignal follows the first aborted source and its reason', () => {
  const a = new AbortController(), b = new AbortController();
  const result = anySignal([a.signal, b.signal], { fallback: true });
  assert.equal(result.aborted, false);
  const reason = new Error('second');
  b.abort(reason);
  assert.equal(result.aborted, true);
  assert.equal(result.reason, reason);
  a.abort(new Error('late'));
  assert.equal(result.reason, reason);
});

test('fallback anySignal returns an aborted signal for an already aborted source', () => {
  const a = new AbortController();
  a.abort('done');
  const result = anySignal([new AbortController().signal, a.signal], { fallback: true });
  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'done');
  assert.equal(anySignal([], { fallback: true }).aborted, false);
});

test('fallback anySignal composes and fires abort events once', () => {
  const root = new AbortController();
  const middle = anySignal([root.signal], { fallback: true });
  const leaf = anySignal([middle, new AbortController().signal], { fallback: true });
  let events = 0;
  leaf.addEventListener('abort', () => events++);
  root.abort('stop');
  assert.equal(leaf.aborted, true);
  assert.equal(leaf.reason, 'stop');
  assert.equal(events, 1);
});

test('fallback anySignal does not retain abandoned results on a long-lived source', { skip: typeof globalThis.gc !== 'function' && 'run with --expose-gc' }, async () => {
  const source = new AbortController();
  for (let i = 0; i < 2000; i++) anySignal([source.signal], { fallback: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  globalThis.gc();
  await new Promise(resolve => setTimeout(resolve, 0));
  const kept = anySignal([source.signal], { fallback: true });
  source.abort('x');
  assert.equal(kept.aborted, true);
});

test('timeoutSignal aborts with a TimeoutError', async () => {
  const signal = timeoutSignal(5);
  // Node's AbortSignal.timeout timer is unref'd: keep the event loop alive meanwhile.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } finally { clearTimeout(keepAlive); }
  assert.equal(signal.reason.name, 'TimeoutError');
});

test('SDK modules load and cancel without AbortSignal.any', () => {
  const script = `
    delete AbortSignal.any; delete AbortSignal.timeout;
    const { anySignal, timeoutSignal, bridgeSignal } = await import(${JSON.stringify(new URL('../../dist/src/abort.js', import.meta.url).href)});
    await import(${JSON.stringify(new URL('../../dist/src/index.js', import.meta.url).href)});
    const c = new AbortController();
    const s = anySignal([c.signal]);
    c.abort('r');
    if (!s.aborted || s.reason !== 'r') throw new Error('anySignal fallback failed');
    const t = timeoutSignal(1);
    const keepAlive = setTimeout(() => {}, 1000);
    await new Promise(r => t.addEventListener('abort', r));
    clearTimeout(keepAlive);
    const outer = new AbortController();
    const bridged = await bridgeSignal(outer.signal);
    outer.abort();
    if (!bridged.signal.aborted) throw new Error('bridge failed');
    bridged.close();
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)) });
  assert.equal(run.status, 0, run.stderr);
});

test('Node refuses an AbortSignal Proxy with the SIGNAL_PROXY detail', async () => {
  const { admitSignal, bridgeSignal } = await import('../../dist/src/abort.js');
  const proxy = new Proxy(new AbortController().signal, {});
  for (const refuse of [() => admitSignal(proxy), () => bridgeSignal(proxy)]) {
    await assert.rejects(async () => refuse(), { code: 'INVALID_ARGUMENT', detail: 'SIGNAL_PROXY' });
  }
  admitSignal(new AbortController().signal);
  assert.throws(() => admitSignal({}), error => error.code === 'INVALID_ARGUMENT' && error.detail === undefined);
});

// React Native 0.88 reimplements AbortSignal in JS with its state on Symbol('aborted')
// (src/private/webapis/dom/abort-api/AbortSignal.js), and Hermes has no getBuiltinModule (#216).
test('a symbol-backed AbortSignal outside Node is admitted and cancels', () => {
  const script = `
    delete process.getBuiltinModule;
    Object.defineProperty(process, 'versions', { value: {}, configurable: true });
    const LISTENERS = Symbol('listeners'), ABORTED = Symbol('aborted'), REASON = Symbol('reason');
    class EventTarget {
      [LISTENERS] = new Map();
      addEventListener(type, listener, options) {
        if (!this[LISTENERS].has(type)) this[LISTENERS].set(type, new Map());
        this[LISTENERS].get(type).set(listener, typeof options === 'object' && options !== null && options.once);
      }
      removeEventListener(type, listener) { this[LISTENERS].get(type)?.delete(listener); }
      dispatchEvent(event) {
        for (const [listener, once] of [...(this[LISTENERS].get(event.type) ?? [])]) {
          if (once) this.removeEventListener(event.type, listener);
          listener.call(this, event);
        }
        return true;
      }
    }
    class AbortSignal extends EventTarget {
      [ABORTED] = false;
      [REASON] = undefined;
      get aborted() { return this[ABORTED]; }
      get reason() { return this[REASON]; }
    }
    class AbortController {
      #signal = Reflect.construct(EventTarget, [], AbortSignal);
      get signal() { return this.#signal; }
      abort(reason) {
        if (this.#signal[ABORTED]) return;
        this.#signal[ABORTED] = true;
        this.#signal[REASON] = reason;
        this.#signal.dispatchEvent({ type: 'abort' });
      }
    }
    Object.defineProperties(globalThis, {
      AbortSignal: { value: AbortSignal, configurable: true, writable: true },
      AbortController: { value: AbortController, configurable: true, writable: true },
    });
    const { admitSignal, bridgeSignal, unsupportedSignalProxy } = await import(${JSON.stringify(new URL('../../dist/src/abort.js', import.meta.url).href)});
    // A Proxy forwards symbol lookups, so it passes this AbortSignal's own brand check.
    new AbortController().signal.aborted;
    Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get.call(new Proxy(new AbortController().signal, {}));
    const outer = new AbortController();
    admitSignal(outer.signal);
    if (unsupportedSignalProxy(outer.signal)) throw new Error('ordinary signal refused');
    admitSignal(new Proxy(new AbortController().signal, {}));
    const bridged = await bridgeSignal(outer.signal, true);
    if (bridged.signal.aborted) throw new Error('bridged signal aborted early');
    outer.abort('stop');
    if (!bridged.signal.aborted) throw new Error('bridge did not propagate cancellation');
    bridged.close();
    let refused;
    try { admitSignal({}); } catch (error) { refused = error; }
    if (refused?.code !== 'INVALID_ARGUMENT') throw new Error('non-signal admitted');
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)) });
  assert.equal(run.status, 0, run.stderr);
});

// React Native 0.87+'s JS AbortSignal.any keeps every dependent reachable from its sources
// until one aborts: the SDK uses its WeakRef fallback wherever `any` is not known to hold
// dependents weakly (#301).
test('anySignal uses AbortSignal.any only where it is known to hold dependents weakly', () => {
  const abortUrl = JSON.stringify(new URL('../../dist/src/abort.js', import.meta.url).href);
  const run = setup => spawnSync(process.execPath, ['--input-type=module', '-e', `
    ${setup}
    let calls = 0;
    const native = AbortSignal.any;
    const counted = { any(signals) { calls++; return native.call(AbortSignal, signals); } }.any;
    if (globalThis.jsAny || globalThis.engineAny) Object.defineProperty(AbortSignal, 'any', {
      value: globalThis.engineAny ? counted.bind(AbortSignal) : counted, configurable: true, writable: true });
    const { anySignal, bridgeSignal } = await import(${abortUrl});
    const source = new AbortController();
    const result = anySignal([source.signal]);
    const bridged = await bridgeSignal(source.signal);
    source.abort('r');
    if (!result.aborted || result.reason !== 'r' || !bridged.signal.aborted) throw new Error('not cancelled');
    console.log(calls);
  `], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)) });
  const calls = setup => {
    const result = run(setup);
    assert.equal(result.status, 0, result.stderr);
    return Number(result.stdout.trim());
  };
  // Node: its own any (counted only when wrapped, so wrap it to see the call).
  assert.equal(calls('globalThis.jsAny = true;'), 1);
  // React Native (navigator.product), with a JS any as 0.87+ ships: never called.
  const reactNative = `Object.defineProperty(process, 'versions', { value: {}, configurable: true });
    delete process.getBuiltinModule;
    Object.defineProperty(globalThis, 'navigator', { value: { product: 'ReactNative' }, configurable: true });`;
  assert.equal(calls(`${reactNative} globalThis.jsAny = true;`), 0);
  // Another engine whose any is a JS function (a polyfill): not trusted either.
  const otherEngine = `Object.defineProperty(process, 'versions', { value: {}, configurable: true });
    delete process.getBuiltinModule;`;
  assert.equal(calls(`${otherEngine} globalThis.jsAny = true;`), 0);
  // An engine's own any (as browsers have; a bound function prints as native code): used,
  // by anySignal and by bridgeSignal.
  assert.equal(calls(`${otherEngine} globalThis.engineAny = true;`), 2);
});

// Each wallet call composes its signal with the wallet's lifetime signal. On Hermes, whose
// young-gen collections keep WeakRef targets alive, a follower left for GC made every later
// call slower: releaseSignal unfollows in O(1) when the work settles (#341).
test('releaseSignal unfollows every source and leaves other followers in place', async () => {
  const { releaseSignal } = await import('../../dist/src/abort.js');
  const a = new AbortController(), b = new AbortController();
  const released = anySignal([a.signal, b.signal], { fallback: true });
  const kept = anySignal([a.signal, b.signal], { fallback: true });
  releaseSignal(released);
  releaseSignal(released);
  b.abort('stop');
  assert.equal(released.aborted, false);
  assert.equal(kept.aborted, true);
  assert.equal(kept.reason, 'stop');
  a.abort('late');
  assert.equal(released.aborted, false);
  // A no-op for anything that is not a fallback result still following its sources.
  releaseSignal(undefined);
  releaseSignal(new AbortController().signal);
  releaseSignal(kept);
  const native = anySignal([new AbortController().signal]);
  releaseSignal(native);
  assert.equal(native.aborted, false);
});

test('releaseSignal after the result settles, and a released result still aborts by itself', async () => {
  const { releaseSignal } = await import('../../dist/src/abort.js');
  const source = new AbortController();
  const settled = anySignal([source.signal], { fallback: true });
  source.abort('done');
  assert.equal(settled.aborted, true);
  releaseSignal(settled);
  assert.equal(settled.reason, 'done');
  const aborted = new AbortController();
  aborted.abort('early');
  const immediate = anySignal([aborted.signal], { fallback: true });
  releaseSignal(immediate);
  assert.equal(immediate.reason, 'early');
});

test('following a long-lived source costs O(1) per call, released or not, without GC', () => {
  // Count WeakRef.deref() calls: the old sweep on every follow() made them quadratic.
  const script = `
    let derefs = 0;
    const Native = WeakRef;
    globalThis.WeakRef = class extends Native { deref() { derefs++; return super.deref(); } };
    const { anySignal, releaseSignal } = await import(${JSON.stringify(new URL('../../dist/src/abort.js', import.meta.url).href)});
    const source = new AbortController(), other = new AbortController();
    const calls = 20000;
    for (let i = 0; i < calls; i++) releaseSignal(anySignal([source.signal, other.signal], { fallback: true }));
    const released = derefs;
    derefs = 0;
    // Never released and kept reachable, so no collection can help: the sweep is amortized.
    const kept = [];
    for (let i = 0; i < calls; i++) kept.push(anySignal([source.signal], { fallback: true }));
    const unreleased = derefs;
    source.abort('r');
    if (!kept.every(signal => signal.aborted && signal.reason === 'r')) throw new Error('not cancelled');
    console.log(JSON.stringify({ released, unreleased }));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)) });
  assert.equal(run.status, 0, run.stderr);
  const { released, unreleased } = JSON.parse(run.stdout.trim());
  assert.equal(released, 0);
  assert.ok(unreleased <= 3 * 20000, `${unreleased} deref() calls for 20000 follows`);
});

// Some React Native apps install a `process` shim that sets versions.node (the `process`
// package, node-libs-react-native) but has none of Node's builtins. abort.ts took that for
// Node, found no `node:util` to detect a Proxy, and refused every signal (#342).
test('a React Native `process` shim with versions.node is not taken for Node', () => {
  const script = `
    Object.defineProperty(globalThis, 'navigator', { value: { product: 'ReactNative' }, configurable: true });
    const real = globalThis.process;
    globalThis.process = { versions: { node: '18.0.0' }, env: {} };
    const abort = await import(${JSON.stringify(new URL('../../dist/src/abort.js', import.meta.url).href)});
    const { platformName, nodeBuiltins } = await import(${JSON.stringify(new URL('../../dist/src/runtime/platform.js', import.meta.url).href)});
    globalThis.process = real;
    if (platformName !== 'react-native' || nodeBuiltins) throw new Error('taken for Node: ' + platformName);
    const outer = new AbortController();
    abort.admitSignal(outer.signal);
    abort.refuseSignalProxy(outer.signal);
    const bridged = await abort.bridgeSignal(outer.signal, true);
    outer.abort('stop');
    if (!bridged.signal.aborted) throw new Error('bridge did not propagate cancellation');
    bridged.close();
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)) });
  assert.equal(run.status, 0, run.stderr);
});
