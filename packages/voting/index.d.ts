import type { EngineTransport } from '@zcashlabs/zcash.js';
import type { LightClient, WalletClient } from '@zcashlabs/zcash.js';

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
  /**
   * Performs every request in place of the global `fetch`. On React Native the engine performs every request
   * itself (configs, rounds, the round list and the round driver's) unless this is given; given, they go through
   * it, the driver's on the JavaScript thread. React Native's own `fetch` follows redirects and, on iOS, sends the
   * app's cookies to the redirect target: pass one that follows no redirects and has no cookie store.
   */
  fetch?: typeof fetch;
  /**
   * Cancels createVoting's own config fetches (`ABORTED`); later calls take their own signal.
   * Each config, round or PIR request fails with `TRANSPORT_ERROR` after 30 s without a full response.
   */
  signal?: AbortSignal;
  /** The engine the wallet runs on, on Node and browsers (`createEngine` from `@zcashlabs/zcash.js-voting/engine`). */
  engine?: Pick<EngineTransport, 'start'>;
  /**
   * How many of the round driver's network requests advance() performs at once, 1 to 256
   * (default 16). The driver sends a vote's helper shares in parallel, each with its own deadline.
   */
  maxConcurrentRequests?: number;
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
/** The round's plan as the run last read it (zcash_voting's RoundPlanView); the fields apps act on, and the rest. */
export interface RoundPlan {
  round_id: string;
  /** The round is bound to a hotkey: a delegation went past being prepared, or a vote or share exists. */
  hotkey_bound: boolean;
  /** A helper share is still unconfirmed: schedule `trackShares()`. */
  has_unconfirmed_shares: boolean;
  /** Delegation needs the wallet's signing material: pass `delegation` (a `signer()` token). */
  needs_delegation_signing: boolean;
  needs_bundle_setup: boolean;
  completed_for_display: boolean;
  [key: string]: unknown;
}
/** A step failure a run recorded (zcash_voting's RoundStepFailureRecordView). */
export interface RoundStepFailure {
  step: RoundStep | null;
  bundle_index: number | null;
  failure: { kind: string; step: RoundStep | null; message: string; [key: string]: unknown };
}
/**
 * What `advance()` reports (zcash_voting's RoundRunReportView). `plan`, `tally` and `failures` are
 * absent when the round was not driven (a finalized or failed round); `plan` also when the run
 * stopped before it read one.
 */
export interface RoundReport {
  quiescence: { kind: QuiescenceKind; [key: string]: unknown };
  plan?: RoundPlan | null;
  tally?: { completed_proposals: number; total_proposals: number; remaining_obligations: number };
  /** Failures in the order they happened; a run can record some and still finish the rest. */
  failures?: readonly RoundStepFailure[];
  [key: string]: unknown;
}
/** A step of the round driver (zcash_voting's NextStepView). */
export interface RoundStep {
  kind: 'delegate' | 'advance_delegation' | 'advance_imported_delegation' | 'cast_vote' | 'advance_vote'
    | 'advance_vote_batch' | 'submit_shares' | 'confirm_share';
  bundle_index: number; proposal_id: number; choice: number; share_index: number;
}
/**
 * What `advance()`'s `onProgress` receives (#295): the driver's own events (zcash_voting's
 * RoundDriveEventView) while it runs, `events_dropped` when the app read too slowly to see them all
 * (the engine keeps the latest 256), and `quiescence` once, last, with the run's outcome.
 *
 * Proofs show in `step_progress` events: `progress.kind` `delegation` with `delegation_progress`
 * `proof_starting` … `proof_complete` (ZKP1, one per bundle), and `vote_commit` with
 * `vote_commit_stage` `proof_starting`, `proof_progress` (`proof_progress` 0 to 1) and then
 * `share_payloads_building` once the vote proof (ZKP2, one per bundle and proposal) is done.
 */
export type RoundEvent =
  | { kind: 'plan_refreshed'; plan: Record<string, unknown>; tally: { completed_proposals: number; total_proposals: number; remaining_obligations: number } }
  | { kind: 'step_selected' | 'step_finished' | 'awaiting_repoll' | 'step_failed'; step: RoundStep | null; [key: string]: unknown }
  | { kind: 'step_progress'; step: RoundStep | null; progress: { kind: string; bundle_index?: number | null; proposal_id?: number | null;
      delegation_progress?: string | null; vote_commit_stage?: string | null; proof_progress?: number | null; [key: string]: unknown } }
  | { kind: 'bundle_skipped'; bundle_index: number; step: RoundStep | null }
  | { kind: 'events_dropped'; count: number }
  | { kind: 'quiescence'; quiescence: RoundReport['quiescence'] };
/** One share-tracking pass (zcash_voting's ShareTrackingPassReportView). */
export interface ShareTrackingPass {
  /** Unconfirmed shares when the pass began; `null` when it failed before it could look. */
  unconfirmed_at_entry: number | null;
  confirmed: readonly { bundle_index: number; proposal_id: number; share_index: number }[];
  resubmitted: readonly unknown[];
  ambiguous: readonly unknown[];
  /** Shares whose recovery material is missing: retrying cannot repair them. */
  unrecoverable: readonly { bundle_index: number; proposal_id: number; share_index: number }[];
  cancelled: boolean;
  /** Seconds until the next pass should run; `null` when nothing is pending. */
  next_delay_seconds: number | null;
}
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
  /**
   * Rounds the config lists but leaves out: entries that do not decode (`malformed`) or that no trusted key signed
   * (`unauthenticated`). `detail` says why, as far as the entry shows (a legacy `auth_version`, untrusted keys, ...).
   */
  skippedRounds(): readonly { roundId: string; reason: 'malformed' | 'unauthenticated'; detail?: string }[];
  /**
   * Fetches the vote chain's metadata for one round, binds it to the signed config, registers the
   * round in the voting database and returns it. Refetched on every call. Every configured vote
   * server is asked: when more than one answers, they must agree on the proposals (ids, titles,
   * options and their order), or it rejects with `SERVERS_DISAGREE`, as do `ballot()` and the calls
   * that fetch the round for it. The config does not sign proposals.
   */
  round(roundId: string, options?: CallOptions): Promise<Round>;
  /**
   * The rounds open for ballots (status `ACTIVE` and `voteEndTime` still ahead of `nowSeconds`,
   * default now), from one request for the vote chain's round list. Each is bound to the signed
   * config as `round()` binds it; rounds the config does not authenticate are left out. Nothing is
   * written to the voting database. Tries the vote servers in order: each server's
   * overview (`/rounds/overview`, the rounds not yet finalized) first, its full list only when it
   * has none. The list is reused for 60 seconds (the servers send no ETag or Last-Modified);
   * `fresh: true` fetches it again, and `refresh()` drops it.
   */
  openRounds(options?: CallOptions & { nowSeconds?: number; fresh?: boolean }): Promise<readonly { roundId: string; round: Round }[]>;
  /**
   * Fetches the dynamic config again (the first mirror that validates), so `rounds()`,
   * `skippedRounds()` and `openRounds()` see rounds published since `createVoting()`.
   * The static config stays the one `createVoting()` pinned. Rejects as `createVoting()` does.
   */
  refresh(options?: CallOptions): Promise<void>;
  /**
   * A new random voting hotkey, which nothing can recover: prefer `deriveHotkey()`. The engine never
   * stores it: store `secret` (like a mnemonic) per wallet and round
   * before its first use, and load it on every later run. A hotkey made again for a round already started
   * cannot vote with the weight delegated to the first. `secret` is the only copy left on this side:
   * clear it with `fill(0)` once stored.
   */
  generateHotkey(): Promise<{ secret: Uint8Array; address: Uint8Array }>;
  /**
   * The account's recoverable hotkey for the round: derived in the engine from the account's
   * spending key and the round id, so the same mnemonic, account and round give the same hotkey on
   * any device, and a lost copy is derived again with `signer()`. Another round or account gives
   * an unrelated hotkey. `signerToken` is `signer()`'s for `accountId`; it rejects with the
   * wallet's `SIGNER_REQUIRED` for a token not bound to the account. As with `generateHotkey()`,
   * `secret` is the only copy left on this side: clear it with `fill(0)` once cached.
   */
  deriveHotkey(roundId: string, input: { accountId: string; signerToken: number }): Promise<{ secret: Uint8Array; address: Uint8Array }>;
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
   * The signer token for `accountId`. Pass `mnemonic` and `passphrase` as UTF-8 bytes, as the SDK's
   * `accounts.import` takes them, and clear them after the call. Strings are accepted too but cannot
   * be cleared; any other type rejects with `INVALID_ARGUMENT` naming it.
   */
  signer(accountId: string, mnemonic: string | Uint8Array, passphrase?: string | Uint8Array): Promise<number>;
  /**
   * Releases a token `signer()` returned: the engine forgets the account's spending key. Release it
   * once the delegation's `advance()` has returned; `deriveHotkey()` and a later delegation need a
   * new `signer()`. `close()` releases every token this instance still holds. Rejects with
   * `INVALID_ARGUMENT` for a token this instance did not issue or already released.
   */
  releaseSigner(signerToken: number): Promise<void>;
  /**
   * Rejects with `ABORTED` when `signal` aborts (or `CLOSED` when close() is called), at
   * once. The driver stops at its next checkpoint; a proof already running finishes on its
   * own thread and is kept for the next run, which waits for it to be saved (#366).
   */
  advance(roundId: string, input?: {
    hotkeySecret?: Uint8Array; delegation?: Delegation; nowSeconds?: number; signal?: AbortSignal;
    /** Called with each driver event as the run goes, then with its end (#295). A callback that throws does not stop the run. */
    onProgress?: (event: RoundEvent) => void;
    /** Vote proofs proved at once, 1 to 15 (default 1). Each takes about 220 MB at its peak. */
    maxProofConcurrency?: number;
  }): Promise<RoundReport>;
  /**
   * One pass over the round's helper shares that only background tracking finishes (what
   * `background_share_work_only` lists): polls helpers for confirmation and resubmits what is
   * overdue before vote end. Run the next pass after `next_delay_seconds`. Rejects like `advance()`.
   */
  trackShares(roundId: string, options?: { signal?: AbortSignal; nowSeconds?: number }): Promise<ShareTrackingPass>;
  /**
   * Stops any running advance(), waits for every call in flight to end, releases the `signer()`
   * tokens still held, then closes the voting database without waiting for a proof in progress
   * (the engine closes it once the proof is saved: see `whenProofsSaved()`). Calls waiting when
   * close() runs, and later calls, reject with `CLOSED`. Every close() returns the first one's
   * promise. Resolves also when the wallet or engine closed first (closing the wallet closes its
   * voting database).
   */
  close(): Promise<void>;
  /**
   * Resolves once every proof that a stopped `advance()` left running has been saved (or its
   * driver has ended): await it after stopping runs or `close()`, before closing the wallet.
   * Closing the wallet waits for a proof only 10 seconds, and on an encrypted wallet a proof
   * still running then is discarded. Works before and after `close()`. `signal` stops the wait
   * (`ABORTED`); the proof goes on.
   */
  whenProofsSaved(options?: { signal?: AbortSignal }): Promise<void>;
}

export function createVoting(wallet: WalletClient, options: VotingOptions): Promise<Voting>;

/**
 * The codes voting rejects with, the same on every platform (see the voting guide's Errors section),
 * for an exhaustive `switch` on `error.code`.
 */
export type VotingErrorCode =
  | 'INVALID_ARGUMENT' | 'TRANSPORT_ERROR' | 'CONFIG_INVALID' | 'PROTOCOL_MISMATCH' | 'NETWORK_MISMATCH'
  | 'RUNTIME_UNAVAILABLE' | 'ASSET_UNAVAILABLE' | 'ABORTED' | 'CLOSED' | 'NOT_ELIGIBLE' | 'STORAGE_ERROR'
  | 'STORAGE_BUSY' | 'RESOURCE_LIMIT' | 'WORKER_CRASHED' | 'RUNTIME_PANIC' | 'DOMAIN_INVALID' | 'VOTING_FAILED'
  | 'SYNC_REQUIRED' | 'RETRY_LATER' | 'SERVERS_DISAGREE';

/**
 * Every error this package and its engines reject with. `message` is fixed package text, never a
 * supplied URL, path, server or engine text, or a secret; such text, when there is any, is in `cause`,
 * for diagnostics only. Branch on `code`.
 */
export interface VotingError extends Error {
  readonly name: 'VotingError';
  /** A `VotingErrorCode`; from `signer()`, also one of the wallet's own codes. */
  readonly code: VotingErrorCode | (string & {});
  /** The engine's own code, when `code` is the documented code it maps to. For diagnostics only. */
  readonly engineCode?: string;
  /** The HTTP status of a `TRANSPORT_ERROR` or `ASSET_UNAVAILABLE` that returned one. */
  readonly status?: number;
}

/** Whether `value` is an error voting made (like the SDK's `isZcashError`); it reads no property of a foreign value. */
export function isVotingError(value: unknown): value is VotingError;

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
  /** `light` must be on `network` (known by its genesis block), or this rejects with `NETWORK_MISMATCH` before any request. */
  resolveAnchor(args: { pir: string; light: Pick<LightClient, 'network'> & { getTreeState(args: { height: number; signal?: AbortSignal }): Promise<{ encoded: Uint8Array }> };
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
