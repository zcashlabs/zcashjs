import type { EngineTransport } from '@zcashlabs/zcash.js';

export interface VotingEngine extends EngineTransport {
  /** Stops every engine thread. Close wallets and voting first. */
  close(): Promise<void>;
}

/**
 * Starts the voting engine on Node.
 * - `wasm`: the engine module, as a path, URL or bytes. Defaults to the `engine.wasm` this package ships.
 * - `root`: the directory the engine sees as `/`; wallet and voting paths are absolute paths inside it.
 */
export function createEngine(options: { wasm?: string | URL | Uint8Array; root: string; maximumPages?: number }): VotingEngine;
