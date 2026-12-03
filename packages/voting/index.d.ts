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
  /** Cancels createVoting's own config fetches; later calls take their own signal. */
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
  /**
   * Rejects with `ABORTED` when `signal` aborts (or `CLOSED` when close() is called),
   * once the round driver has stopped.
   */
  advance(roundId: string, input?: {
    hotkeySecret?: Uint8Array; delegation?: Delegation; nowSeconds?: number; signal?: AbortSignal;
  }): Promise<RoundReport>;
  /** Stops any running advance(), waits for it, then closes the voting database. */
  close(): Promise<void>;
}

export function createVoting(wallet: WalletClient, options: VotingOptions): Promise<Voting>;

/** PIR tree geometry the dynamic voting config advertises. */
export interface PirLayout { pir_depth: number; tier0_layers: number; tier1_layers: number; poly_len: number }
/** The snapshot a round is anchored to. */
export interface RoundAnchor {
  readonly snapshotHeight: number;
  readonly snapshotBlockhash: string;
  readonly ncRoot: string;
  readonly nullifierImtRoot: string;
  readonly pirLayout: PirLayout;
}
export interface BallotProposal {
  id: number;
  title: string;
  description?: string;
  options: { index: number; label: string; description?: string }[];
}
/** Building a round (#95): everything short of the coordinator-approved chain write. */
export interface RoundBuilder {
  resolveAnchor(args: { pir: string; light: { getTreeState(args: { height: number; signal?: AbortSignal }): Promise<{ encoded: Uint8Array }> };
    network: 'mainnet' | 'testnet' | 'regtest'; signal?: AbortSignal }): Promise<RoundAnchor>;
  describeRound(args: { anchor: RoundAnchor; proposals: BallotProposal[]; voteEndTime: number }): Promise<Record<string, unknown>>;
  proposeCommand(args: { descriptionPath: string; node: string; chainId: string; from: string }): string[];
  attestRound(args: { roundId: string; eaPk: Uint8Array; layout: PirLayout; keyId: string; secret: Uint8Array }):
    Promise<{ entry: { auth_version: number; ea_pk: string; signatures: { key_id: string; alg: string; sig: string }[] }; publicKey: string }>;
}
export function createRoundBuilder(options?: { engine?: unknown; fetch?: typeof fetch }): RoundBuilder;
