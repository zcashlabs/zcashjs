// Generated (React Native, and Node/browser for runtime.engine) from the bindings/ JS glue with the native
// binding shim in place of wasm-bindgen output (scripts/build-react-native.js).
import type { NativeTransport } from './platform.js';
import type { InitializedViews, InitializedSigners } from '../wallet/session.js';

export interface NativeOpenedStorage { readonly generation: number; readonly instance: string }
export interface NativeWalletRuntime {
  readonly invalid: boolean;
  readonly signers: InitializedSigners;
  openMemory(format: string, parameters: Uint8Array, genesis: Uint8Array): Promise<NativeOpenedStorage>;
  openPath(directory: string, format: string, parameters: Uint8Array, genesis: Uint8Array,
    key?: Uint8Array): Promise<NativeOpenedStorage>;
}
export interface NativeIdentity {
  readonly format: 'zakura-native/1';
  readonly abiVersion: number;
  readonly revision: string;
  readonly dependencyGraphSha256: string;
  readonly target: string;
  readonly wallet: boolean;
}
export function createRuntimeBindings(transport: NativeTransport, runtime: number): unknown;
export function createStatelessBindings(transport: NativeTransport): {
  sha256(bytes: Uint8Array): Uint8Array;
  random_bytes(length: number): Uint8Array;
  identity(): NativeIdentity;
  proving_load(path: string, sha256: string, length: number): Promise<Uint8Array>;
  proving_unload(): Promise<undefined>;
  file_sha256(path: string): Promise<string>;
};
export function initializeNativeWalletRuntime(bindings: unknown): NativeWalletRuntime;
export function viewsForStorage(storage: NativeOpenedStorage): InitializedViews;
export function consensusContext(format: string, parameters: Uint8Array, height: number): unknown;
/** The engine for the glue's stateless calls when it is not the JSI module (runtime.engine). */
export function useNativeTransport(transport: NativeTransport): void;
/** Native revision this SDK build was produced against (the git tree of bindings/). */
export const expectedNativeRevision: string;
