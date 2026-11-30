import type { EngineTransport } from '@zcashlabs/zcash.js';
import type { WalletClient } from '@zcashlabs/zcash.js';

export interface VotingOptions {
  /** Pinned static config source, e.g. `https://…/static-voting-config.json?checksum=sha256:<hex>`. */
  config: string;
  network: 'mainnet' | 'testnet' | 'regtest';
  /**
   * Voting database file. Defaults to `voting.db` in the wallet's directory, which
   * an encrypted wallet requires: its voting data is encrypted with the wallet's key.
   */
  path?: string;
  /** Scopes this wallet's voting state within the database. */
  walletId: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** The engine the wallet runs on, on Node and browsers (`createEngine` from `@zcashlabs/zcash.js-voting/engine`). */
  engine?: Pick<EngineTransport, 'start'>;
}

export interface Proposal { id: number; title: string; options: readonly unknown[] }
export interface Round {
  roundParams: unknown;
  title: string;
  proposals: readonly Proposal[];
  voteEndTime: number;
  ceremonyPhaseStart: number;
  status: number;
}
export interface Choice { proposalId: number; option: number | null }
export interface Delegation { accountId: string; signerToken: number; treeState: Uint8Array; roundName?: string }
export interface RoundReport { quiescence: { kind: string; [key: string]: unknown }; [key: string]: unknown }

export interface Voting {
  rounds(): readonly { roundId: string; eaPk: string }[];
  round(roundId: string): Promise<Round>;
  generateHotkey(): Promise<{ secret: Uint8Array; address: Uint8Array }>;
  ballot(roundId: string, choices: readonly Choice[]): Promise<void>;
  /** Splits the account's eligible notes at the snapshot into the round's bundles; the driver then delegates them. */
  setupBundles(roundId: string, input: { accountId: string; treeState: Uint8Array }): Promise<unknown>;
  eligibility(roundId: string, input: { accountId: string; treeState: Uint8Array }): Promise<{
    distinctNotes: number; eligibleWeightZatoshi: number; eligible: boolean;
  }>;
  signer(accountId: string, mnemonic: string, passphrase?: string): Promise<number>;
  advance(roundId: string, input?: { hotkeySecret?: Uint8Array; delegation?: Delegation; nowSeconds?: number }): Promise<RoundReport>;
  close(): Promise<void>;
}

export function createVoting(wallet: WalletClient, options: VotingOptions): Promise<Voting>;
