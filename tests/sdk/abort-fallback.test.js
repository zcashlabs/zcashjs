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
