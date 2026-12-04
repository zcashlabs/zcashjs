import { invalidArgument } from './errors.js';
import { nodeBuiltins, reactNative } from './runtime/platform.js';

const NativeController = AbortController;
/**
 * The AbortController installed when the SDK loaded (on React Native, its own). The SDK's
 * own controllers use it: their signals go through the AbortSignal methods captured below,
 * which reject the signals of a polyfill installed later (abortcontroller-polyfill,
 * react-native-polyfill-globals), and every call failed with TRANSPORT_ERROR (#434).
 */
export const OwnAbortController: typeof AbortController = NativeController;
/** The AbortSignal of {@link OwnAbortController}: test `instanceof` against this one. */
export const OwnAbortSignal: typeof AbortSignal = AbortSignal;
const NativeSignalPrototype: object = AbortSignal.prototype;
const nativeSignal = Object.getOwnPropertyDescriptor(AbortController.prototype, 'signal')!.get!;
export const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const nativeAbort = AbortController.prototype.abort;
// React Native's AbortSignal polyfill may not expose a global EventTarget.
function inherited<T>(name: string): T {
  for (let proto: object | null = AbortSignal.prototype; proto; proto = Object.getPrototypeOf(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (descriptor && typeof descriptor.value === 'function') return descriptor.value as T;
  }
  throw new TypeError(`AbortSignal.prototype.${name} is unavailable`);
}
const nativeAdd = inherited<EventTarget['addEventListener']>('addEventListener');
const nativeRemove = inherited<EventTarget['removeEventListener']>('removeEventListener');
/** EventTarget methods captured from AbortSignal at load (no global EventTarget needed). */
export const addListener = nativeAdd;
export const removeListener = nativeRemove;
/** The same methods resolved at call time, honoring later prototype changes. */
export const currentAddListener: EventTarget['addEventListener'] = function (this: EventTarget, ...args) {
  return Reflect.apply(inherited<EventTarget['addEventListener']>('addEventListener'), this, args);
};
export const currentRemoveListener: EventTarget['removeEventListener'] = function (this: EventTarget, ...args) {
  return Reflect.apply(inherited<EventTarget['removeEventListener']>('removeEventListener'), this, args);
};
const signalReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')?.get;
// Node's builtins, never a React Native `process` shim's (#342).
const nodeRuntime = nodeBuiltins;
const nodeHost = (globalThis as { process?: { getBuiltinModule(name: string): unknown } }).process;
const getBuiltin = nodeRuntime ? nodeHost!.getBuiltinModule.bind(nodeHost) : undefined;
const describeFunction = Function.prototype.toString;
/**
 * Whether an `AbortSignal.any` is known to hold its dependent signals weakly, as the DOM
 * specification requires and Node and the browsers do. React Native 0.87+ ships a JS `any`
 * (src/private/webapis/dom/abort-api) that adds a strong listener to every source until one
 * aborts: each wallet call composed with the wallet's lifetime signal would stay reachable
 * until `close()` (#301). Anything else that is not the engine's own function (a JS
 * polyfill) is not trusted either; the SDK's WeakRef fallback is used instead.
 */
function weakAny(any: unknown): any is typeof AbortSignal.any {
  if (typeof any !== 'function') return false;
  if (reactNative) return false;
  if (nodeRuntime) return true;
  try {
    return /\{\s*\[native code\]\s*\}\s*$/.test(Reflect.apply(describeFunction, any, []) as string);
  } catch {
    return false;
  }
}
const nativeAny = weakAny(AbortSignal.any) ? AbortSignal.any.bind(AbortSignal) : undefined;
const Weak = typeof WeakRef === 'function' ? WeakRef : undefined;

interface Follower { deref(): AbortController | undefined }
interface Followers { readonly set: Set<Follower>; sweepAt: number }
// One listener per source; followers are held weakly so abandoned results can be collected.
const followers = new WeakMap<AbortSignal, Followers>();
// Each fallback result's follower and sources, so releaseSignal can unfollow in O(1) (#341).
const following = new WeakMap<AbortSignal, { follower: Follower; sources: readonly AbortSignal[] }>();
function follow(source: AbortSignal, follower: Follower) {
  let entry = followers.get(source);
  if (!entry) {
    const created: Followers = { set: new Set(), sweepAt: 64 };
    entry = created;
    followers.set(source, created);
    nativeAdd.call(source, 'abort', () => {
      followers.delete(source);
      const reason = signalReason?.call(source);
      for (const follower of created.set) {
        const target = follower.deref();
        if (target) nativeAbort.call(target, reason);
      }
      created.set.clear();
    }, { once: true });
  }
  const { set } = entry;
  // Followers that were never released wait for GC, which Hermes defers to old-gen
  // collections. Sweeping on every follow made each call cost O(live followers), so calls
  // slowed down as they accumulated (#341). Sweep only when the set has doubled since:
  // amortized O(1), and a long-lived source still stays bounded.
  if (set.size >= entry.sweepAt) {
    for (const held of set) if (!held.deref()) set.delete(held);
    entry.sweepAt = Math.max(64, set.size * 2);
  }
  set.add(follower);
}

/**
 * Stop a result of {@link anySignal} from following its sources, in O(1) per source, once
 * the work it guards has settled. Without it a fallback result stays in each source's
 * follower set until it is garbage collected (#341). A no-op for anything else.
 */
export function releaseSignal(signal: AbortSignal | undefined): void {
  const entry = signal && following.get(signal);
  if (!entry) return;
  following.delete(signal);
  for (const source of entry.sources) followers.get(source)?.set.delete(entry.follower);
}

/**
 * AbortSignal.any with a listener-based fallback for engines that lack it, or whose `any`
 * is not known to hold dependents weakly (React Native, #301). Call {@link releaseSignal}
 * on the result when the work it guards settles.
 */
export function anySignal(signals: readonly AbortSignal[], options: { fallback?: boolean } = {}): AbortSignal {
  // Resolved at call time like the direct AbortSignal.any calls this replaces.
  const any = (AbortSignal as { any?: typeof AbortSignal.any }).any;
  if (!options.fallback && weakAny(any)) return Reflect.apply(any, AbortSignal, [signals]);
  const controller = new NativeController();
  const result: AbortSignal = nativeSignal.call(controller);
  for (const source of signals) {
    if (signalAborted.call(source)) {
      nativeAbort.call(controller, signalReason?.call(source));
      return result;
    }
  }
  const sources = [...signals];
  const follower: Follower = Weak ? new Weak(controller) : { deref: () => controller };
  for (const source of sources) follow(source, follower);
  following.set(result, { follower, sources });
  // Drop references once the result settles.
  nativeAdd.call(result, 'abort', () => releaseSignal(result), { once: true });
  return result;
}

/** AbortSignal.timeout with a timer-based fallback. */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof OwnAbortSignal.timeout === 'function') return OwnAbortSignal.timeout(ms);
  const controller = new NativeController();
  const reason = typeof DOMException === 'function'
    ? new DOMException('The operation timed out.', 'TimeoutError')
    : Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
  setTimeout(() => nativeAbort.call(controller, reason), ms);
  return nativeSignal.call(controller);
}

/**
 * Whether a signal is a Proxy the SDK must refuse. A Proxy around a signal runs caller code
 * inside the SDK's captured `aborted`/listener calls (and can report a different state on
 * each read), which input ownership forbids.
 * - Web IDL signals (browsers, Bun) and React Native's older WeakMap-backed polyfill
 *   brand-check intrinsically: the probe below throws, so nothing extra is needed.
 * - Node's signal keeps its state on a symbol, which a Proxy forwards: `node:util` detects it,
 *   and without it the check fails closed.
 * - Other runtimes with a plain-JS signal (React Native 0.88 keeps state on
 *   `Symbol('aborted')`) cannot detect a Proxy, and refusing one gains nothing: that symbol
 *   is reachable with `Object.getOwnPropertySymbols`, so an ordinary signal can already carry
 *   a caller accessor. Failing closed there rejected every signal, the SDK's own included
 *   (#216). The SDK still acts only on its own bridged/dependent signals.
 */
export const unsupportedSignalProxy: (value: unknown) => boolean = (() => {
  try {
    signalAborted.call(new Proxy(new NativeController().signal, {}));
  } catch {
    return () => false;
  }
  if (!nodeRuntime) return () => false;
  return (getBuiltin?.('node:util') as typeof import('node:util') | undefined)?.types.isProxy ?? (() => true);
})();

/** Refuse a signal Proxy with its own detail, so callers see more than "Invalid argument". */
export function refuseSignalProxy(signal: unknown): void {
  if (unsupportedSignalProxy(signal)) throw invalidArgument('SIGNAL_PROXY');
}

export function admitSignal(signal: unknown): asserts signal is AbortSignal | undefined {
  if (signal === undefined) return;
  refuseSignalProxy(signal);
  try {
    if (typeof signal !== 'object' || signal === null
      || Object.getPrototypeOf(signal) !== NativeSignalPrototype
      || Object.hasOwn(signal, 'aborted') || Object.hasOwn(signal, 'reason')) throw invalidArgument();
    signalAborted.call(signal);
  } catch {
    throw invalidArgument();
  }
}

/** Forward native cancellation without consulting caller getters or event methods. */
// HTTP callbacks can mutate prototypes; protect only signals consumed by HTTP.
// Other adapters require a native signal without own aborted/reason properties.
export async function bridgeSignal(original?: AbortSignal, protect = false) {
  if (original === undefined) return { signal: undefined, close() { } };
  refuseSignalProxy(original);
  try {
    signalAborted.call(original);
    const controller = new NativeController();
    const signal: AbortSignal = nativeSignal.call(controller);
    if (protect) {
      Object.defineProperties(signal, {
        aborted: { get: () => signalAborted.call(signal) },
        addEventListener: { value: nativeAdd.bind(signal) },
        removeEventListener: { value: nativeRemove.bind(signal) },
      });
    }
    let closed = false;
    const onAbort = () => {
      if (!closed && signalAborted.call(original)) nativeAbort.call(controller);
    };
    let dispose: () => void;
    if (nodeRuntime) {
      const { addAbortListener } = getBuiltin!('node:events') as typeof import('node:events');
      // addAbortListener resists stopImmediatePropagation, but reads public methods.
      const view: AbortSignal = nativeSignal.call(new NativeController());
      Object.defineProperties(view, {
        aborted: { get: () => signalAborted.call(original) },
        addEventListener: {
          value: (type: string, listener: EventListener, options: AddEventListenerOptions) =>
            // Synthetic events must not consume the native cancellation listener.
            nativeAdd.call(original, type, listener, { ...options, once: false }),
        },
        removeEventListener: { value: nativeRemove.bind(original) },
      });
      const subscription = addAbortListener(view, onAbort);
      const release = subscription[Symbol.dispose];
      dispose = () => Reflect.apply(release, subscription, []);
    } else {
      // Browser dependent signals propagate independently of caller event delivery.
      const dependent = nativeAny ? nativeAny([original]) : anySignal([original]);
      nativeAdd.call(dependent, 'abort', onAbort);
      dispose = () => {
        nativeRemove.call(dependent, 'abort', onAbort);
        releaseSignal(dependent);
      };
    }
    onAbort();
    return {
      signal,
      close() {
        if (!closed) {
          closed = true;
          dispose();
        }
      },
    };
  } catch {
    throw invalidArgument();
  }
}

/** Wait on an SDK-owned signal; detach after each chunk instead of retaining races. */
export function waitFor<T>(value: PromiseLike<T> | T, signal: AbortSignal, error: () => unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => nativeRemove.call(signal, 'abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(error());
    };
    // Always observe late rejection, even when cancellation has already won.
    Promise.resolve(value).then((result) => {
      cleanup();
      resolve(result);
    }, (reason) => {
      cleanup();
      reject(reason);
    });
    if (signalAborted.call(signal)) onAbort();
    else nativeAdd.call(signal, 'abort', onAbort, { once: true });
  });
}

/** Schedule long delays without overflowing the native timer limit. */
export function schedule(callback: () => void, ms: number) {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    const left = ms - (performance.now() - start);
    if (left <= 0) callback();
    else timer = setTimeout(arm, Math.min(left, 2147483647));
  };
  timer = setTimeout(arm, Math.min(ms, 2147483647));
  return () => clearTimeout(timer);
}
/** SDK-owned signal; cancellation wakes the caller or rejects with its domain error. */
export function delay(ms: number, signal: AbortSignal, error?: () => Error): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (aborted = false) => {
      stop();
      signal.removeEventListener('abort', onAbort);
      if (aborted && error) reject(error());
      else resolve();
    };
    const onAbort = () => finish(true);
    const stop = schedule(() => finish(), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
