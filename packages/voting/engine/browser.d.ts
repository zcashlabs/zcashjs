import type { EngineHost } from '@zcashlabs/zcash.js';

export interface VotingEngine extends EngineHost {
  /** Calls the engine (runtime 0 for stateless calls); resolves with the encoded result. */
  start(runtime: number, name: string, args: Uint8Array): Promise<Uint8Array>;
  /** Stops every engine worker. Close wallets and voting first. */
  close(): void;
}

/**
 * Starts the voting engine in a browser. Needs cross-origin isolation (COOP and COEP).
 * - `wasm`: the engine module. Defaults to the `engine.wasm` this package ships, which bundlers that
 *   resolve `new URL(…, import.meta.url)` emit as an asset; pass a URL to serve it yourself.
 * - `directory`: the OPFS directory the engine sees as `/` (default `zcash-voting`).
 */
export function createEngine(options?: {
  wasm?: string | URL | Response | Uint8Array | ArrayBuffer | WebAssembly.Module;
  directory?: string;
  maximumPages?: number;
  /** Initial memory pages when `wasm` is a precompiled module (otherwise read from its bytes). Default 1024. */
  initialPages?: number;
}): Promise<VotingEngine>;
