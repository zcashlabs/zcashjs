import type { PaymentState, TransactionObservation, TxId } from '../types.js';

export type NativePaymentState = Omit<PaymentState, 'durability' | 'steps'>
  & {
    readonly steps: readonly (Omit<PaymentState['steps'][number], 'attempts' | 'retry'> & {
      /** Absent from rows written before #455 projections; milliseconds since the epoch. */
      readonly retry?: {
        readonly automaticAttempts: number;
        readonly maxAttempts: number | null;
        readonly nextEligibleAt: number | null;
      } | null;
      readonly attempts: readonly (Omit<
        PaymentState['steps'][number]['attempts'][number],
        'startedAt' | 'completedAt'
      >
      & { readonly startedAt: number; readonly completedAt: number | null })[];
    })[];
  };
export interface NativePayment {
  /**
   * For an operation that predates a built-in preset rebind (#482), the exact document it was
   * reviewed under; its consent's route binding was derived under it. Null otherwise; absent
   * from post-quantum operations.
   */
  readonly reviewedUnder?: { readonly parametersFormat: string; readonly parameters: string } | null;
  readonly state: NativePaymentState;
  readonly observationSequence: string;
  readonly observationSequences: readonly string[];
}
export interface PaymentReconcile {
  readonly operationId: string;
  readonly wallTimeMs: number;
  readonly policy?: { readonly maxAttempts: number; readonly minIntervalMs: number };
}
export interface PaymentInventoryInput {
  readonly afterSequence: string;
  readonly highWater?: string;
  readonly limit: number;
  readonly accountId?: string;
  /** Reads the (afterSequence, highWater] window from its newest entry down (#455). */
  readonly newestFirst?: boolean;
}
export interface PaymentInventory {
  readonly revision: string;
  readonly highWater: string;
  readonly observationPosition: string;
  readonly items: readonly { sequence: string; operationId: string }[];
}
export interface PaymentObserve {
  readonly operationId: string;
  readonly stepIndex: number;
  readonly observation: TransactionObservation;
  readonly wallTimeMs: number;
}
export interface PaymentAttemptInput {
  readonly operationId: string;
  readonly stepIndex: number;
  readonly sourceId: string;
  readonly routeBinding: string | null;
  readonly mode: 'explicit' | 'automatic';
  readonly origin?: 'broadcast' | 'send' | 'shield';
  readonly wallTimeMs: number;
  readonly monotonicElapsedMs: number | null;
  readonly observationSequence: string;
  readonly policy?: { readonly maxAttempts: number; readonly minIntervalMs: number };
}
export interface PaymentAttempt { readonly attemptId: string; readonly bytes: Uint8Array; readonly txid: TxId }
export interface PaymentAttemptFinish {
  readonly operationId: string;
  readonly attemptId: string;
  readonly outcome: 'acknowledged' | 'rejected' | 'unknown';
  readonly txid?: TxId;
  readonly wallTimeMs: number;
  readonly diagnosticCode?: string;
}
export interface NativeFinalized {
  readonly operationId: string;
  readonly stepIndex: 0;
  readonly artifactId: string;
  readonly txid: TxId;
  readonly bytes: Uint8Array;
  readonly exactBytesSha256: string;
  readonly revision: string;
}
export interface NativeFusedInput {
  readonly operationId: string;
  readonly proposalId: string;
  readonly reviewCommitment: string;
  readonly token: number;
  readonly spend: Uint8Array;
  readonly output: Uint8Array;
}
export interface NativeFused {
  readonly operationId: string;
  readonly revision: string;
  readonly transactions: readonly (Omit<NativeFinalized, 'stepIndex' | 'artifactId'>
    & { readonly stepIndex: number; readonly artifactId: string | null })[];
}

/** `pq_propose` input (#459): Rust resolves the route; nothing is inferred here. */
export interface NativePqProposeInput {
  readonly revision: string;
  readonly accountId: string;
  readonly to: string;
  readonly amount: string; // decimal zatoshis or 'max'
  readonly funding: 'ironwood' | 'bonsai';
  readonly allowBonsaiRecipient?: boolean;
  readonly allowTransparentRecipient?: boolean;
  readonly confirmations: import('../types.js').ConfirmationsPolicy;
  readonly maxFee?: string;
  readonly idempotencyKey?: string;
}
/** The immutable review of a PQ operation, bound to the network by `reviewCommitment`. */
export interface NativePqReview {
  readonly version: number;
  readonly kind: 'pq';
  readonly origin: 'proposal' | 'backfill';
  readonly operationId: string;
  readonly accountId: string;
  readonly route: string;
  readonly funding: string;
  readonly recipient: { readonly address: string; readonly receiver: string; readonly visibility: string } | null;
  readonly recipientValue?: string;
  readonly fee?: string;
  readonly change?: { readonly pool: string; readonly amount: string };
  readonly txVersion: number;
  readonly pcztVersion: number;
  readonly branchId: number;
  readonly targetHeight: number | null;
  readonly expiryHeight: number;
  readonly lockExpiryHeight: number;
  readonly restricted: boolean;
  readonly revision?: string;
  readonly reviewCommitment: string;
  /** Binds exported requests, imported replies and signatures to this review. */
  readonly proposalId?: string;
}
/** `pq_lookup_intent`: the intent of `pq_propose` without a revision; a key is required. */
export type NativePqLookupInput = Omit<NativePqProposeInput, 'revision'> & { readonly idempotencyKey: string };
/** Optional binding of a PQ step to the reviewed proposal (PCZT_ASSOCIATION_MISMATCH otherwise). */
export interface NativePqBound {
  readonly operationId: string;
  readonly proposalId?: string;
  readonly reviewCommitment?: string;
}
export interface NativePqExport {
  readonly operationId: string;
  readonly pczt: string;
  readonly funding: readonly string[];
  readonly txVersion: number;
  readonly pcztVersion: number;
  readonly coinType: number;
}
export interface NativePqSigned {
  readonly operationId: string;
  readonly txid: string;
  readonly exactBytesSha256: string;
  readonly revision: string;
}
export type NativePqBroadcast
  = | { readonly status: 'ready'; readonly attemptId: string; readonly txid: TxId; readonly bytes: Uint8Array }
    | { readonly status: 'needs'; readonly requests: readonly Record<string, unknown>[] };
