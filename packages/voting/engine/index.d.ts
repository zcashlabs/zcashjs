// `@zcashlabs/zcash.js-voting/engine`: one declaration for both hosts, so the types are
// the same under every moduleResolution. The options pick the host: `root` is Node's.
import type { EngineHost, EngineTransport } from '@zcashlabs/zcash.js';

/** The voting engine on Node: engine threads as worker_threads, files under `root`. */
export interface NodeVotingEngine extends EngineTransport {
  /** Stops every engine thread. Close wallets and voting first. */
  close(): Promise<void>;
}

/** The voting engine in a browser: run in workers, files in OPFS. */
export interface BrowserVotingEngine extends EngineHost {
  /** Calls the engine (runtime 0 for stateless calls); resolves with the encoded result. */
  start(runtime: number, name: string, args: Uint8Array): Promise<Uint8Array>;
  /** Stops every engine worker. Close wallets and voting first. */
  close(): Promise<void>;
}

export type VotingEngine = NodeVotingEngine | BrowserVotingEngine;

export interface NodeEngineOptions {
  /**
   * The engine module, as a path, `file:` URL or bytes. Defaults to the `engine.wasm` of the installed
   * `@zcashlabs/zcash.js-voting-engine`.
   */
  wasm?: string | URL | Uint8Array | ArrayBuffer;
  /** The directory the engine sees as `/`; wallet and voting paths are absolute paths inside it. */
  root: string;
  maximumPages?: number;
}

export interface BrowserEngineOptions {
  /**
   * The engine module. Defaults to the `engine.wasm` of the installed `@zcashlabs/zcash.js-voting-engine`,
   * which bundlers that resolve `new URL(…, import.meta.url)` emit as an asset; pass a URL to serve it yourself.
   */
  wasm?: string | URL | Response | Uint8Array | ArrayBuffer | WebAssembly.Module;
  /** The OPFS directory the engine sees as `/` (default `zcash-voting`). */
  directory?: string;
  maximumPages?: number;
  /** Initial memory pages when `wasm` is a precompiled module (otherwise read from its bytes). Default 1024. */
  initialPages?: number;
}

/** Starts the voting engine on Node. */
export function createEngine(options: NodeEngineOptions): Promise<NodeVotingEngine>;
/** Starts the voting engine in a browser. Needs cross-origin isolation (COOP and COEP). */
export function createEngine(options?: BrowserEngineOptions): Promise<BrowserVotingEngine>;
