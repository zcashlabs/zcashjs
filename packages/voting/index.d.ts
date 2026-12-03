import type { EngineTransport } from '@zcashlabs/zcash.js';
import type { WalletClient } from '@zcashlabs/zcash.js';

export interface VotingOptions {
  /**
   * Pinned static config source, e.g. `https://…/static-voting-config.json?checksum=sha256:<hex>`.
   * It must carry `checksum=sha256:<64 lowercase hex>`, or createVoting rejects with
   * `INVALID_ARGUMENT` naming `config`, unless `allowUnpinnedConfig` is `true`.
   */
  config: string;
  /**
   * Accepts a `config` without a checksum. The static config is the trust root (it names the
   * keys that sign each round), so an unpinned one trusts whatever the server serves.
   * For development only. Default `false`.
   */
  allowUnpinnedConfig?: boolean;
  /**
   * The wallet's network: createVoting rejects with `NETWORK_MISMATCH` when the wallet is on
   * another one (a custom wallet network is never `mainnet`).
   */
  network: 'mainnet' | 'testnet' | 'regtest';
  /**
   * Voting database file. Defaults to `voting.db` in the wallet's directory, which
   * an encrypted wallet requires: its voting data is encrypted with the wallet's key.
   */
  path?: string;
  /** Scopes this wallet's voting state within the database. */
  walletId: string;
  fetch?: typeof fetch;
  /**
   * Cancels createVoting's own config fetches (`ABORTED`); later calls take their own signal.
   * Each config, round or PIR request fails with `TRANSPORT_ERROR` after 30 s without a full response.
   */
  signal?: AbortSignal;
  /** The engine the wallet runs on, on Node and browsers (`createEngine` from `@zcashlabs/zcash.js-voting/engine`). */
  engine?: Pick<EngineTransport, 'start'>;
}

export interface ProposalOption { index: number; label: string; description?: string }
export interface Proposal { id: number; title: string; options: readonly ProposalOption[] }
/** The round's parameters from the vote chain, bound to the signed config (zcash_voting's VotingRoundParams). */
export interface RoundParams {
  /** The round id, 64 lowercase hex characters. */
  vote_round_id: string;
  /** The snapshot height: fetch the tree state there for `eligibility`, `setupBundles` and delegation. */
  snapshot_height: number;
  /** The election public key the config signed, as byte values. */
  ea_pk: readonly number[];
  /** The note commitment tree root at the snapshot, as byte values. */
  nc_root: readonly number[];
  /** The nullifier IMT root at the snapshot, as byte values. */
  nullifier_imt_root: readonly number[];
}
/**
 * A round's status on the vote chain (its SessionStatus): `PENDING` (4) while the key ceremony
 * runs, `ACTIVE` (1) while voting is open, `TALLYING` (2) after `voteEndTime` (only share reveals),
 * `FINALIZED` (3) once tallied, and `CEREMONY_FAILED` (5). Ballots are accepted only while open.
 */
export declare const RoundStatus: {
  readonly ACTIVE: 1; readonly TALLYING: 2; readonly FINALIZED: 3; readonly PENDING: 4; readonly CEREMONY_FAILED: 5;
};
export type RoundStatus = (typeof RoundStatus)[keyof typeof RoundStatus];
export interface Round {
  roundParams: RoundParams;
  title: string;
  proposals: readonly Proposal[];
  /** When voting ends, in Unix seconds. */
  voteEndTime: number;
  ceremonyPhaseStart: number;
  status: RoundStatus;
}
export interface Choice { proposalId: number; option: number | null }
export interface Delegation { accountId: string; signerToken: number; treeState: Uint8Array; roundName?: string }
/**
 * Why a round run stopped: what the app does next (zcash_voting's RoundQuiescenceKind).
 * `round_closed`: voting has ended (status past `ACTIVE`, or `voteEndTime` reached), so the app
 * cannot act; `quiescence.status` is the round's status, and `quiescence.unmet` what the driver
 * would otherwise have asked for. A finalized or failed round is not driven at all.
 */
export type QuiescenceKind =
  | 'round_closed' | 'no_work_left' | 'needs_bundle_setup' | 'persisted_chain_terminal' | 'needs_ballot'
  | 'needs_delegation_signatures' | 'background_share_work_only' | 'cancelled' | 'chain_terminal'
  | 'chain_recovery_stalled' | 'failures' | 'pass_budget_exhausted';
export interface RoundReport { quiescence: { kind: QuiescenceKind; [key: string]: unknown }; [key: string]: unknown }
/**
 * The account at the round's snapshot. `generation` overrides the wallet's engine generation.
 * `signal` cancels the wait for the round's metadata (`ABORTED`), before the engine call.
 */
export interface PipelineInput { accountId: string; treeState: Uint8Array; generation?: number; signal?: AbortSignal }
/**
 * `signal` cancels the wait for the round's metadata from the vote server: the call rejects with
 * `ABORTED`. Calls sharing one fetch keep it until the last of them aborts.
 */
export interface CallOptions { signal?: AbortSignal }
export interface Eligibility {
  distinctNotes: number;
  eligibleWeightZatoshi: number;
  eligible: boolean;
  /** Trailing bundles a persisted earlier layout leaves out of this round. */
  skippedSuffixBundles: number;
  skippedSuffixNotes: number;
  skippedSuffixValueZatoshi: number;
}
/** The round's delegation bundles (zcash_voting's BundleLayout). */
export interface BundleLayout {
  bundle_count: number;
  eligible_weight_zatoshi: number;
  dropped_count: number;
  privacy_trim_dropped_bundles: number;
  privacy_trim_dropped_notes: number;
  privacy_trim_dropped_value_zatoshi: number;
  skipped_suffix_bundles: number;
  skipped_suffix_notes: number;
  skipped_suffix_value_zatoshi: number;
}

/**
 * Every call that takes a `roundId` requires 64 lowercase hex characters (a `roundId` from
 * `rounds()`), and rejects anything else with `INVALID_ARGUMENT` before any request.
 */
export interface Voting {
  rounds(): readonly { roundId: string; eaPk: string }[];
  /** Rounds the config lists but leaves out: entries that do not decode (`malformed`) or that no trusted key signed (`unauthenticated`). */
  skippedRounds(): readonly { roundId: string; reason: 'malformed' | 'unauthenticated'; detail?: string }[];
  /**
   * Fetches the vote chain's metadata for one round, binds it to the signed config, registers the
   * round in the voting database and returns it. Refetched on every call.
   */
  round(roundId: string, options?: CallOptions): Promise<Round>;
  /**
   * The rounds open for ballots (status `ACTIVE` and `voteEndTime` still ahead of `nowSeconds`,
   * default now), from one request for the vote chain's round list. Each is bound to the signed
   * config as `round()` binds it; rounds the config does not authenticate are left out. Nothing is
   * written to the voting database. Tries the vote servers in order, like `round()`.
   */
  openRounds(options?: CallOptions & { nowSeconds?: number }): Promise<readonly { roundId: string; round: Round }[]>;
  /**
   * Fetches the dynamic config again (the first mirror that validates), so `rounds()`,
   * `skippedRounds()` and `openRounds()` see rounds published since `createVoting()`.
   * The static config stays the one `createVoting()` pinned. Rejects as `createVoting()` does.
   */
  refresh(options?: CallOptions): Promise<void>;
  generateHotkey(): Promise<{ secret: Uint8Array; address: Uint8Array }>;
  /**
   * Rejects with `INVALID_ARGUMENT` for an empty `choices` (skip a proposal with `option: null`) or
   * a round that no longer takes ballots (status past `ACTIVE`, or `voteEndTime` reached).
   */
  ballot(roundId: string, choices: readonly Choice[], options?: CallOptions): Promise<void>;
  /**
   * Splits the account's eligible notes at the snapshot into the round's bundles; the driver then delegates them.
   * Rejects with `NOT_ELIGIBLE` for an account with no spendable notes there, or too few for the minimum weight.
   */
  setupBundles(roundId: string, input: PipelineInput): Promise<BundleLayout>;
  /** An account `setupBundles` would refuse with `NOT_ELIGIBLE` resolves `{ eligible: false }` with zero counts. */
  eligibility(roundId: string, input: PipelineInput): Promise<Eligibility>;
  /**
   * The signer token for `accountId`. `mnemonic` and `passphrase` are strings or UTF-8 bytes (as the
   * SDK's `accounts.import` takes them); any other type rejects with `INVALID_ARGUMENT` naming it.
   */
  signer(accountId: string, mnemonic: string | Uint8Array, passphrase?: string | Uint8Array): Promise<number>;
  /**
   * Rejects with `ABORTED` when `signal` aborts (or `CLOSED` when close() is called),
   * once the round driver has stopped.
   */
  advance(roundId: string, input?: {
    hotkeySecret?: Uint8Array; delegation?: Delegation; nowSeconds?: number; signal?: AbortSignal;
  }): Promise<RoundReport>;
  /**
   * Stops any running advance(), waits for every call in flight to end, then closes the voting
   * database. Calls waiting when close() runs, and later calls, reject with `CLOSED`.
   * Every close() returns the first one's promise. Resolves also when the wallet or engine
   * closed first (closing the wallet closes its voting database).
   */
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
/** The round description `svoted tx vote create-voting-session` consumes. */
export interface RoundDescription {
  readonly snapshot_height: number;
  readonly snapshot_blockhash: string;
  readonly proposals_hash: string;
  readonly vote_end_time: number;
  readonly nullifier_imt_root: string;
  readonly nc_root: string;
  readonly proposals: readonly BallotProposal[];
}
/** Building a round (#95): everything short of the coordinator-approved chain write. */
export interface RoundBuilder {
  resolveAnchor(args: { pir: string; light: { getTreeState(args: { height: number; signal?: AbortSignal }): Promise<{ encoded: Uint8Array }> };
    network: 'mainnet' | 'testnet' | 'regtest'; signal?: AbortSignal }): Promise<RoundAnchor>;
  /** `voteEndTime` is in Unix seconds and in the future; milliseconds or a past time reject with `INVALID_ARGUMENT`. */
  describeRound(args: { anchor: RoundAnchor; proposals: BallotProposal[]; voteEndTime: number }): Promise<RoundDescription>;
  proposeCommand(args: { descriptionPath: string; node: string; chainId: string; from: string }): string[];
  /**
   * `eaPk`: the round's 32-byte election key, as bytes or as the base64 `rounds()` lists.
   * `secret`: the 32-byte ed25519 signing key named `keyId` (1 to 128 characters) in the static config.
   */
  attestRound(args: { roundId: string; eaPk: Uint8Array | string; layout: PirLayout; keyId: string; secret: Uint8Array }):
    Promise<{ entry: { auth_version: number; ea_pk: string; signatures: { key_id: string; alg: string; sig: string }[] }; publicKey: string }>;
}
export function createRoundBuilder(options?: { engine?: Pick<EngineTransport, 'start'>; fetch?: typeof fetch }): RoundBuilder;
