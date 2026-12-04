// Platform selection. React Native has no WebAssembly or workers: the Zakura core is
// a native library reached through a transport installed by @zcashlabs/zcash.js-native.
import { failure } from '../errors.js';

export type PlatformName = 'node' | 'browser' | 'react-native';

/** The JSI object the React Native module installs as `globalThis.__zakuraNative`. */
export interface NativeTransport {
  /** Synchronous call; runtime 0 runs stateless functions. Returns an encoded result. */
  call(runtime: number, name: string, args: Uint8Array): Uint8Array;
  /** Owner-thread call resolving with an encoded result. */
  start(runtime: number, name: string, args: Uint8Array): Promise<Uint8Array>;
  createRuntime(): number;
  destroyRuntime(runtime: number): void;
}

const host = globalThis as {
  navigator?: { product?: string };
  process?: { versions?: { node?: string }; getBuiltinModule?: unknown };
  __zakuraNative?: NativeTransport;
};

export const platformName: PlatformName = host.navigator?.product === 'ReactNative'
  ? 'react-native'
  : typeof host.process?.versions?.node === 'string' ? 'node' : 'browser';
export const reactNative = platformName === 'react-native';
/**
 * Node, with its builtin modules reachable synchronously. React Native apps often install a
 * `process` shim that sets `versions.node` (the `process` package, node-libs-react-native), so
 * `versions.node` alone does not mean Node: React Native is ruled out first (#342).
 */
export const nodeBuiltins = platformName === 'node' && typeof host.process?.getBuiltinModule === 'function';

export function nativeTransport(): NativeTransport {
  const transport = host.__zakuraNative;
  if (!transport || typeof transport.call !== 'function' || typeof transport.start !== 'function'
    || typeof transport.createRuntime !== 'function' || typeof transport.destroyRuntime !== 'function') {
    throw failure('RUNTIME_UNAVAILABLE', 'runtime', 'configure',
      'The Zakura native module is not installed for this platform. Add @zcashlabs/zcash.js-native (or, for '
      + 'voting, @zcashlabs/zcash.js-native-voting), or its -android or -ios build, to the React Native app.');
  }
  return transport;
}

/**
 * On React Native, fail with nativeTransport()'s RUNTIME_UNAVAILABLE before validating
 * caller input: without the native package the companion's URL setup is missing too, and
 * React Native 0.79's partial URL would make a valid endpoint look invalid (#343).
 */
export function requireReactNativeTransport(): void {
  if (reactNative) nativeTransport();
}

/**
 * The native transport with its own failures marked as the engine's (#343, #381). The
 * native side reports a verdict on its input inside the result bytes; an exception from the
 * transport itself (a JSI error, a crash, a rejected or throwing start) never is one, so it
 * becomes Error('RUNTIME_UNAVAILABLE') whatever its type. Callers then neither blame the
 * caller's input (INVALID_ARGUMENT) nor the wallet's storage (STORAGE_ERROR) for it.
 */
export function guardNativeTransport(native: NativeTransport): NativeTransport {
  const failed = () => new Error('RUNTIME_UNAVAILABLE');
  const guarded: Partial<NativeTransport> = {
    call(...args) {
      try {
        return native.call(...args);
      } catch {
        throw failed();
      }
    },
    createRuntime: () => native.createRuntime(),
    destroyRuntime: id => native.destroyRuntime(id),
  };
  // The glue runs owner-bound calls synchronously when the transport has no start.
  if (typeof native.start === 'function') {
    guarded.start = (...args) => {
      let pending;
      try {
        pending = native.start(...args);
      } catch {
        throw failed();
      }
      return Promise.resolve(pending).catch(() => {
        throw failed();
      });
    };
  }
  return guarded as NativeTransport;
}
