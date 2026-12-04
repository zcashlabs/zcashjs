// React Native wallet owner: the WASM worker's control protocol (initialize, signers,
// open) served in-process over a LocalChannel. Each owner is one native runtime (a
// Rust owner thread with its own wallet domain), mirroring one WASM worker.
import type { InitializedViews } from '../wallet/session.js';
import { installWalletWorker } from '../wallet/worker.js';
import { errorTag } from '../errors.js';
import { LocalPort } from './local-channel.js';
import { guardNativeTransport, type NativeTransport } from './platform.js';
import {
  consensusContext, createRuntimeBindings, createStatelessBindings, expectedNativeRevision,
  initializeNativeWalletRuntime, useNativeTransport, viewsForStorage,
} from './native-glue.mjs';
import type { NativeWalletRuntime } from './native-glue.mjs';
import { walletProfile } from './wallet-profile.js';

const knownFailures = new Set(['STORAGE_KEY_MISMATCH', 'STORAGE_BUSY', 'STORAGE_QUOTA', 'STORAGE_ERROR',
  'INVALID_ARGUMENT', 'PROTOCOL_MISMATCH', 'RESOURCE_LIMIT', 'NETWORK_MISMATCH', 'SCHEMA_MISMATCH',
  'VIEWING_SCHEMA_REQUIRED', 'MIGRATION_REQUIRED']);
// Native tags reported as a public code with the tag as its `detail` (#285).
const detailedFailures: Record<string, string> = { STORAGE_DIRECTORY_UNSAFE: 'STORAGE_ERROR' };
// Failures of the engine itself, never the storage's or the caller's (#381): the guarded
// transport's own failure (a JSI error, a rejected or throwing start), a native panic, a
// result this glue cannot decode, or a function the library lacks (JS and native versions
// differ). The storage recovery advice (check, restore or wipe it) would be wrong for them.
const engineFailures: Record<string, string> = {
  'RUNTIME_UNAVAILABLE': 'RUNTIME_UNAVAILABLE',
  'RUNTIME_PANIC': 'RUNTIME_UNAVAILABLE',
  'CLOSED': 'RUNTIME_UNAVAILABLE',
  'DOMAIN_INVALID': 'RUNTIME_UNAVAILABLE',
  'null pointer passed to rust': 'RUNTIME_UNAVAILABLE',
  'PROTOCOL_MISMATCH': 'PROTOCOL_MISMATCH',
  'METHOD_NOT_SUPPORTED': 'PROTOCOL_MISMATCH',
};

/** Runtime identity reported to the host; native code is identified, not hash-checked. */
export function nativeRuntimeIdentity(transport: NativeTransport) {
  const native = createStatelessBindings(transport).identity();
  return {
    ...walletProfile,
    mode: 'native' as const,
    buildSha256: native.revision,
    dependencyGraphSha256: native.dependencyGraphSha256,
    native,
  };
}

/** Start a native owner behind `control`; returns its teardown. */
export function startNativeWorker(control: LocalPort | MessagePort, native: NativeTransport): () => void {
  useNativeTransport(native);
  // Every native call of this owner goes through the guard, its wallet calls included.
  const transport = guardNativeTransport(native);
  let phase: 'new' | 'ready' | 'failed' = 'new';
  let runtimeId = 0;
  let runtime: NativeWalletRuntime | undefined;
  let signerPort = false;
  const post = (value: Record<string, unknown>) => control.postMessage(value);
  const fail = (id: unknown, code: string, fatal: boolean, detail?: string) => {
    if (fatal) phase = 'failed';
    post({ type: 'failure', code, id, fatal, ...(detail ? { detail } : {}) });
  };
  // In-process ports, or real ones when the engine lives in a worker (browsers).
  const isPort = (value: unknown): value is MessagePort => value instanceof LocalPort
    || (typeof MessagePort === 'function' && value instanceof MessagePort);

  function initialize(data: Record<string, unknown>) {
    if (phase !== 'new') return fail(data.id, 'PROTOCOL_MISMATCH', true);
    const identity = nativeRuntimeIdentity(transport);
    if (!identity.native.wallet || identity.native.abiVersion !== 1) return fail(data.id, 'PROTOCOL_MISMATCH', true);
    // The JS glue and the native library must come from the same bindings revision: an
    // over-the-air JS update that changed the SDK without a native rebuild lands here (#336).
    if (expectedNativeRevision !== 'unversioned' && identity.native.revision !== expectedNativeRevision) {
      return fail(data.id, 'PROTOCOL_MISMATCH', true, 'NATIVE_REVISION_MISMATCH');
    }
    runtimeId = transport.createRuntime();
    if (!runtimeId) return fail(data.id, 'RUNTIME_UNAVAILABLE', true);
    runtime = initializeNativeWalletRuntime(createRuntimeBindings(transport, runtimeId));
    phase = 'ready';
    post({ type: 'ready', identity, id: data.id });
  }

  async function open(data: Record<string, unknown>) {
    let owner: InitializedViews | undefined;
    let fallback = 'RUNTIME_UNAVAILABLE';
    const storage = data.storage as Record<string, unknown> | undefined;
    const key = storage?.encryptionKey;
    try {
      if (phase !== 'ready' || !runtime || !isPort(data.port)) throw Error('PROTOCOL_MISMATCH');
      const { parametersFormat, parameters, genesis } = data;
      if (typeof parametersFormat !== 'string' || !(parameters instanceof Uint8Array)
        || !(genesis instanceof Uint8Array) || genesis.length !== 32) throw Error('INVALID_ARGUMENT');
      // Native document validation precedes storage acquisition.
      consensusContext(parametersFormat, parameters, 0);
      fallback = 'STORAGE_ERROR';
      let opened;
      // On the owner thread, behind any call already running there (#281).
      if (storage?.kind === 'memory') opened = runtime.openMemory(parametersFormat, parameters, genesis);
      else if (storage?.kind === 'native-filesystem' && typeof storage.path === 'string') {
        if (key !== undefined && !(key instanceof Uint8Array && key.length === 32)) throw Error('INVALID_ARGUMENT');
        opened = runtime.openPath(storage.path, parametersFormat, parameters, genesis, key as Uint8Array | undefined);
      } else throw Error('INVALID_ARGUMENT');
      // The native call has its own copy of the key: clear ours before waiting.
      if (key instanceof Uint8Array) key.fill(0);
      opened = await opened;
      // Torn down while the open waited: the runtime's thread closes the database.
      if (!runtimeId) throw Error('PROTOCOL_MISMATCH');
      owner = viewsForStorage(opened);
      installWalletWorker(owner, data.port as MessagePort, () => runtime!.invalid);
      // The engine's runtime and wallet generation, for @zcashlabs/zcash.js-voting (internal).
      post({ type: 'opened', id: data.id, engine: { runtime: runtimeId, generation: owner.generation } });
    } catch (error) {
      // A thrown non-Error (not a native string tag) is the engine's failure too.
      const tag = typeof error === 'string' || error instanceof Error ? errorTag(error) : 'RUNTIME_UNAVAILABLE';
      const engine = typeof tag === 'string' && Object.hasOwn(engineFailures, tag) ? engineFailures[tag] : undefined;
      const detailed = typeof tag === 'string' && Object.hasOwn(detailedFailures, tag) ? tag : undefined;
      const known = typeof tag === 'string' && knownFailures.has(tag);
      try {
        if (owner) await owner.close(owner.generation, owner.instance);
      } catch { /* Report the original failure. */ }
      if (engine) fail(data.id, engine, true);
      else if (detailed) fail(data.id, detailedFailures[detailed]!, runtime?.invalid === true, detailed);
      else fail(data.id, known ? tag : fallback, runtime?.invalid === true || (!known && fallback !== 'STORAGE_ERROR'));
    } finally {
      if (key instanceof Uint8Array) key.fill(0);
    }
  }

  let queue = Promise.resolve();
  control.onmessage = ({ data: raw }: { data: unknown }) => {
    queue = queue.then(() => {
      const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      try {
        switch (data.type) {
          case 'initialize': return initialize(data);
          case 'signers':
            if (phase !== 'ready' || signerPort || !isPort(data.port) || !runtime) {
              return fail(data.id, 'PROTOCOL_MISMATCH', true);
            }
            installWalletWorker(undefined, data.port, () => runtime!.invalid, runtime.signers);
            signerPort = true;
            return post({ type: 'signers-ready', id: data.id });
          case 'open': return open(data);
          default: return fail(data.id, 'PROTOCOL_MISMATCH', true);
        }
      } catch {
        fail(data.id, 'RUNTIME_UNAVAILABLE', true);
      }
    });
  };
  return () => {
    control.close();
    if (runtimeId) transport.destroyRuntime(runtimeId);
    runtimeId = 0;
  };
}
