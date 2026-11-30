import type { EngineTransport } from '@zcashlabs/zcash.js';

export interface VotingEngine extends EngineTransport {
  /** Stops every engine thread. Close wallets and voting first. */
  close(): Promise<void>;
}

/**
 * Starts the voting engine on Node.
 * - `wasm`: the engine module (`engine.wasm` from the voting engine build), as a path, URL or bytes.
 * - `root`: the directory the engine sees as `/`; wallet and voting paths are absolute paths inside it.
 */
export function createEngine(options: { wasm: string | URL | Uint8Array; root: string; maximumPages?: number }): VotingEngine;
