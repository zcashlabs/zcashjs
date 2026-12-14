// Post-quantum (NU8 v7) payments through the ordinary wallet operations (#459).
//
// Rust owns every decision: the route (from the full original address), input selection
// and reservation, the immutable review, signing (an Ironwood-funded request, which holds
// the account's full viewing key, never leaves Rust), exposure, and broadcast admission.
// This module validates the public shapes, chooses the operation by its explicit funding,
// and projects the review. Nothing here infers a route or reinterprets a policy.
import type {
  BonsaiPhraseSigner, Op, PqPcztExchange, PqProposal, PqRoute, PqSendIntent, PqSigned, Signer, SyncStatus,
  TransactionPolicy, TxId, ConfirmationsPolicy, WalletClient, AccountId, NonEmpty, PqSentEntry,
} from '../types.js';
import type { openWalletRuntime } from '../runtime/wallet.js';
import type { NativePqBound, NativePqProposeInput, NativePqReview } from './payment-journal-types.js';
import type { WalletSync } from './sync.js';
import { snapshot, ownBytes } from '../clients/owned-plumbing.js';
import { operation } from '../clients/light-chain-reads.js';
import { failure, invalidArgument } from '../errors.js';
import { hex } from '../hash.js';
import { txId } from '../primitives.js';
import { memorySignerAuthority } from './memory-signer.js';
import { CATCH_UP_ROUNDS, fresh, progressed } from './propose-intent.js';
import type { OrdinaryProposeArgs } from './propose-intent.js';

type Wallet = Awaited<ReturnType<typeof openWalletRuntime>>;
type Session = Wallet['session'];

const ROUTES: readonly PqRoute[] = ['ironwood-bonsai', 'bonsai-bonsai', 'bonsai-ironwood', 'bonsai-transparent'];
const PCZT_MAGIC = [0x50, 0x43, 0x5a, 0x54]; // "PCZT"
const PCZT_VERSION = 3;
const MAX_ZATOSHI = 1n << 63n;
export const protocol = () => failure('PROTOCOL_MISMATCH', 'proposal', 'reopen', 'Invalid PQ operation reply.');
const limit = () => failure('RESOURCE_LIMIT', 'proposal', 'configure', 'Proposal input exceeds its bound.');
/** Keys of a PQ payment intent; anything else (memo, payments, shielding) is refused. */
export const PQ_INTENT_KEYS = ['accountId', 'to', 'amount', 'funding', 'allowBonsaiRecipient',
  'allowTransparentRecipient', 'idempotencyKey', 'maxFee'] as const;

export const isPqFunding = (value: unknown): value is 'ironwood' | 'bonsai' =>
  value === 'ironwood' || value === 'bonsai';
const operationId = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw invalidArgument();
  return value;
};
export const isOperationId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function text(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !value.length) throw invalidArgument();
  if (value.length > maximum) throw limit();
  return value;
}
function flag(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') throw invalidArgument();
  return value;
}
function zatoshi(value: unknown, positive: boolean): bigint {
  if (typeof value !== 'bigint' || value < (positive ? 1n : 0n) || value >= MAX_ZATOSHI) throw invalidArgument();
  return value;
}
function bytes(text: unknown): Uint8Array {
  if (typeof text !== 'string' || text.length % 2 || !/^[0-9a-f]*$/.test(text)) throw protocol();
  return Uint8Array.from(text.match(/../g) ?? [], byte => parseInt(byte, 16));
}
const amount = (value: unknown): bigint => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(value)) throw protocol();
  return BigInt(value);
};
const height = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 0xffff_ffff) throw protocol();
  return value as number;
};

/** Validates a PQ intent: single recipient, explicit funding, explicit consent flags. */
export function pqIntent(args: PqSendIntent & Op, confirmations: ConfirmationsPolicy) {
  const input = snapshot(args, [...PQ_INTENT_KEYS, 'signal']);
  if (!isPqFunding(input.funding)) throw invalidArgument();
  const allowBonsai = flag(input.allowBonsaiRecipient),
    allowTransparent = flag(input.allowTransparentRecipient);
  const native: Omit<NativePqProposeInput, 'revision'> = {
    accountId: text(input.accountId, 128),
    to: text(input.to, 2048),
    amount: input.amount === 'max' ? 'max' : zatoshi(input.amount, true).toString(),
    funding: input.funding,
    ...(allowBonsai === undefined ? {} : { allowBonsaiRecipient: allowBonsai }),
    ...(allowTransparent === undefined ? {} : { allowTransparentRecipient: allowTransparent }),
    confirmations,
    ...(input.maxFee === undefined ? {} : { maxFee: zatoshi(input.maxFee, false).toString() }),
    ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: text(input.idempotencyKey, 256) }),
  };
  return { native, signal: input.signal };
}

/** The public projection of a PQ review. A backfilled (unreviewed) request is not a proposal. */
export function pqProposal(review: NativePqReview): PqProposal {
  if (!review || review.kind !== 'pq' || review.origin !== 'proposal' || review.restricted !== false) {
    throw failure('ROLE_PRECONDITION', 'proposal', 'correct-input',
      'This operation has no reviewed proposal; it can be cancelled, never authorized.');
  }
  const route = review.route as PqRoute;
  const recipient = review.recipient;
  if (!ROUTES.includes(route) || !isPqFunding(review.funding) || !recipient
    || typeof recipient.address !== 'string'
    || !['bonsai', 'transparent', 'ironwood'].includes(recipient.receiver)
    || !['transparent', 'shielded'].includes(recipient.visibility)
    || !review.change || !['ironwood', 'bonsai'].includes(review.change.pool)
    || typeof review.revision !== 'string' || !/^[0-9a-f]{64}$/.test(review.reviewCommitment)
    || typeof review.proposalId !== 'string' || !/^[0-9a-f]{64}$/.test(review.proposalId)) throw protocol();
  return Object.freeze({
    kind: 'pq' as const,
    operationId: operationId(review.operationId),
    accountIds: Object.freeze([text(review.accountId, 128)]) as unknown as NonEmpty<AccountId>,
    revision: review.revision,
    reviewCommitment: review.reviewCommitment,
    proposalId: review.proposalId,
    route,
    funding: review.funding,
    recipient: Object.freeze({
      address: recipient.address,
      receiver: recipient.receiver as PqProposal['recipient']['receiver'],
      visibility: recipient.visibility as PqProposal['recipient']['visibility'],
    }),
    recipientValue: amount(review.recipientValue),
    totalFee: amount(review.fee),
    change: Object.freeze({ pool: review.change.pool as 'ironwood' | 'bonsai', amount: amount(review.change.amount) }),
    transactionVersion: height(review.txVersion),
    pcztVersion: height(review.pcztVersion),
    targetHeight: height(review.targetHeight),
    expiryHeight: height(review.expiryHeight),
    lockExpiryHeight: height(review.lockExpiryHeight),
  }) as unknown as PqProposal;
}

/** The proposal binding the engine checks on export, import and signing (PCZT_ASSOCIATION_MISMATCH). */
export const pqBound = (proposal: PqProposal) => ({
  operationId: proposal.operationId, proposalId: proposal.proposalId, reviewCommitment: proposal.reviewCommitment,
});

/** True when a value is (structurally) a PQ proposal rather than an ordinary one. */
export const isPqProposal = (value: unknown): value is PqProposal =>
  !!value && typeof value === 'object' && Object.getOwnPropertyDescriptor(value, 'kind')?.value === 'pq';

/**
 * The reviewed proposal of a stored PQ operation, rebuilt from its committed review (#459):
 * after a reopen, `send({ proposal })` needs no idempotency key or app-saved copy.
 */
export async function pqStoredProposal(session: Session, args: { operationId: unknown } & Op) {
  const { operationId: raw, signal } = snapshot(args, ['operationId', 'signal']);
  const stored = await session.pq.get({ operationId: operationId(raw), ...(signal ? { signal } : {}) });
  if (!stored) {
    throw failure('OPERATION_NOT_FOUND', 'proposal', 'correct-input', 'The wallet operation does not exist.');
  }
  return pqProposal(stored.review);
}

/** Re-reads a supplied PQ proposal's stored review; the caller's copy is never trusted. */
export async function pqBinding(session: Session, proposal: PqProposal, signal?: AbortSignal) {
  const input = snapshot(proposal, ['kind', 'operationId', 'accountIds', 'revision', 'reviewCommitment', 'proposalId',
    'route',
    'funding', 'recipient', 'recipientValue', 'totalFee', 'change', 'transactionVersion', 'pcztVersion',
    'targetHeight', 'expiryHeight', 'lockExpiryHeight']);
  const id = operationId(input.operationId);
  const stored = await session.pq.get({ operationId: id, ...(signal ? { signal } : {}) });
  if (!stored) {
    throw failure('OPERATION_NOT_FOUND', 'proposal', 'correct-input', 'The wallet operation does not exist.');
  }
  const current = pqProposal(stored.review);
  if (current.reviewCommitment !== input.reviewCommitment) {
    throw failure('STALE_PROPOSAL', 'proposal', 'review-new-proposal',
      'The proposal does not match the stored review.');
  }
  return current;
}

/**
 * `propose` for a PQ intent. A retained idempotency key returns its committed review (never
 * repriced); otherwise the wallet must satisfy the configured freshness, as an ordinary
 * proposal must, and Rust resolves, selects and reserves in one transaction.
 */
export function pqPropose(
  session: Session,
  sync: Pick<WalletSync, 'getSyncStatus' | 'sync'> | undefined,
  confirmations: ConfirmationsPolicy,
  freshness: TransactionPolicy['freshness'],
) {
  return async (args: PqSendIntent & Op): Promise<PqProposal> => {
    const { native, signal } = pqIntent(args, confirmations);
    const pending = operation(signal);
    let timer: ReturnType<typeof setTimeout> | undefined,
      timedOut = false;
    try {
      pending.check();
      if (native.idempotencyKey !== undefined) {
        // A retained key returns what was committed, never repriced or gated on freshness.
        const { idempotencyKey } = native;
        const found = await session.pq.lookup({ ...native, idempotencyKey, signal: pending.signal });
        if (found) return pqProposal(found);
        pending.check();
      }
      let revision: string;
      if (sync) {
        if (freshness.mode === 'catch-up') {
          timer = setTimeout(() => {
            timedOut = true;
            pending.cancel();
          }, freshness.timeoutMs);
        }
        let status: SyncStatus = await pending.wait(sync.getSyncStatus({ signal: pending.signal }));
        for (let round = 0; freshness.mode === 'catch-up' && round < CATCH_UP_ROUNDS
          && !fresh(status, freshness.maxLagBlocks); round++) {
          const before = status;
          status = await pending.wait(sync.sync({ signal: pending.signal }));
          if (round > 0 && !progressed(before, status)) break;
        }
        pending.check();
        if (!fresh(status, freshness.maxLagBlocks)) {
          throw failure('SYNC_REQUIRED', 'proposal', 'sync', 'Wallet does not satisfy proposal freshness.');
        }
        clearTimeout(timer);
        timer = undefined;
        revision = status.scan.revision;
      } else {
        // The compatibility shim (wallet.bonsai.propose) kept its prior contract: no freshness gate.
        revision = (await session.scan.state({ signal: pending.signal })).revision;
      }
      return pqProposal(await session.pq.propose({ ...native, revision, signal: pending.signal }));
    } catch (error) {
      if (timedOut) throw failure('TIMEOUT', 'proposal', 'sync', 'Proposal catch-up deadline exceeded.');
      throw error;
    } finally {
      clearTimeout(timer);
      pending.close();
    }
  };
}

/** Refuses anything but a PCZT v3 before it reaches the wallet. */
export function pcztV3(value: unknown): string {
  if (!(value instanceof Uint8Array)) throw invalidArgument();
  if (value.length < 8 || PCZT_MAGIC.some((b, i) => value[i] !== b)) {
    throw failure('INVALID_PCZT', 'authorization', 'correct-input', 'Not a PCZT.');
  }
  const version = new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(4, true);
  if (version !== PCZT_VERSION) {
    throw failure('UNSUPPORTED_VERSION', 'authorization', 'correct-input', 'Bonsai payments use PCZT v3.');
  }
  return hex(value);
}

/** `pczt.export` for a PQ proposal: the saved Bonsai-funded request, exposure recorded first. */
export async function pqExport(session: Session, args: { proposal: PqProposal } & Op): Promise<PqPcztExchange> {
  const input = snapshot(args, ['proposal', 'signal']);
  const proposal = snapshot(input.proposal, ['kind', 'operationId', 'accountIds', 'revision',
    'reviewCommitment', 'proposalId', 'route', 'funding', 'recipient', 'recipientValue', 'totalFee', 'change',
    'transactionVersion', 'pcztVersion', 'targetHeight', 'expiryHeight', 'lockExpiryHeight']);
  const id = operationId(proposal.operationId);
  const out = await session.pq.export({
    operationId: id,
    ...(typeof proposal.proposalId === 'string' ? { proposalId: proposal.proposalId } : {}),
    ...(typeof proposal.reviewCommitment === 'string' ? { reviewCommitment: proposal.reviewCommitment } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (out.operationId !== id || !Array.isArray(out.funding) || out.funding.length > 256) throw protocol();
  return Object.freeze({
    operationId: id,
    bytes: bytes(out.pczt),
    funding: Object.freeze(out.funding.map(txId)) as readonly TxId[],
    transactionVersion: height(out.txVersion),
    pcztVersion: height(out.pcztVersion),
  });
}

function signed(id: string, value: { operationId: string; txid: string; exactBytesSha256: string }): PqSigned {
  if (value.operationId !== id || !/^[0-9a-f]{64}$/.test(value.exactBytesSha256)) throw protocol();
  return Object.freeze({ operationId: id, txid: txId(value.txid), exactBytesSha256: value.exactBytesSha256 });
}

/** `pczt.import` with `kind: 'pq'`: an external signer's reply, combined with the saved request. */
export async function pqImport(
  session: Session, args: { operationId: string; bytes: Uint8Array; kind: 'pq' } & Op,
): Promise<PqSigned> {
  const input = snapshot(args, ['operationId', 'bytes', 'kind', 'signal']);
  if (input.kind !== 'pq') throw invalidArgument();
  const id = operationId(input.operationId);
  const pczt = pcztV3(input.bytes);
  return signed(id, await session.pq.import({
    operationId: id, pczt, ...(input.signal ? { signal: input.signal } : {}),
  }));
}

/** Copies a phrase signer's secrets; the caller keeps its own buffers. */
function phrase(value: BonsaiPhraseSigner) {
  const input = snapshot(value, ['mnemonic', 'passphrase']);
  if (!(input.mnemonic instanceof Uint8Array)
    || input.passphrase !== undefined && !(input.passphrase instanceof Uint8Array)) throw invalidArgument();
  const own = (bytes: Uint8Array, maximum: number) => ownBytes(bytes, invalidArgument, invalidArgument, maximum);
  return {
    mnemonic: own(input.mnemonic, 4096),
    ...(input.passphrase === undefined ? {} : { passphrase: own(input.passphrase, 65536) }),
  };
}

/** Signs a phrase-funded (Bonsai) operation; the phrase lives for this call only. */
export async function pqSignBonsai(
  session: Session, bound: NativePqBound, signer: BonsaiPhraseSigner, signal?: AbortSignal,
) {
  const secrets = phrase(signer);
  try {
    const value = await session.pq.signBonsai({ ...bound, ...secrets, ...(signal ? { signal } : {}) });
    return signed(bound.operationId, value);
  } finally {
    secrets.mnemonic.fill(0);
    secrets.passphrase?.fill(0);
  }
}

const externalUnsupported = () => failure('METHOD_NOT_SUPPORTED', 'authorization', 'configure',
  'Ironwood-funded post-quantum payments are signed in the wallet by a memory signer.', false,
  undefined, undefined, undefined, 'EXTERNAL_SIGNING_UNSUPPORTED');

/**
 * Local signing of an unsigned PQ operation, by its funding. Ironwood: the memory signer's
 * spending key, in Rust (any other signer is refused before anything is disclosed).
 * Bonsai: the phrase signer. A signed operation is never signed again.
 */
export async function pqSignLocal(
  wallet: Wallet,
  attached: (accountId: string) => Signer | undefined,
  proposal: PqProposal,
  options: { signer?: Signer | undefined; bonsaiSigner?: BonsaiPhraseSigner | undefined },
  signal: AbortSignal,
): Promise<PqSigned> {
  if (proposal.funding === 'ironwood') {
    if (options.bonsaiSigner !== undefined) throw invalidArgument();
    const signer = options.signer ?? attached(proposal.accountIds[0]);
    if (!signer) throw failure('SIGNER_REQUIRED', 'authorization', 'reattach-signer', 'A signer is required.');
    const authority = memorySignerAuthority(signer);
    if (!authority) throw externalUnsupported();
    authority.checkWallet(wallet);
    return signed(proposal.operationId, await authority.pqSign(wallet, { ...pqBound(proposal), signal }));
  }
  if (options.signer !== undefined) {
    throw failure('METHOD_NOT_SUPPORTED', 'authorization', 'configure',
      'Sign a Bonsai-funded payment with bonsaiSigner, or externally with pczt.export and pczt.import.');
  }
  if (!options.bonsaiSigner) {
    throw failure('SIGNER_REQUIRED', 'authorization', 'reattach-signer',
      'A Bonsai-funded payment needs bonsaiSigner, or external signing through pczt.export and pczt.import.');
  }
  return pqSignBonsai(wallet.session, pqBound(proposal), options.bonsaiSigner, signal);
}

/**
 * Routes `propose` by explicit funding only. Omitted or 'policy': the ordinary planner,
 * with the caller's arguments untouched (byte-identical v6). 'ironwood' or 'bonsai': PQ.
 * Consent flags without PQ funding are refused rather than ignored.
 */
export function routePropose(
  ordinary: (args: OrdinaryProposeArgs) => Promise<unknown>,
  pq: (args: PqSendIntent & Op) => Promise<PqProposal>,
): WalletClient['propose'] {
  return (async (args: Record<string, unknown>) => {
    const funding = Object.getOwnPropertyDescriptor(args ?? {}, 'funding')?.value;
    if (isPqFunding(funding)) return pq(args as unknown as PqSendIntent & Op);
    if (funding !== undefined && funding !== 'policy') throw invalidArgument();
    if (['allowBonsaiRecipient', 'allowTransparentRecipient', 'bonsaiSigner']
      .some(key => Object.hasOwn(args ?? {}, key))) {
      throw failure('INVALID_ARGUMENT', 'validation', 'correct-input',
        'Recipient consent applies only to funding: \'ironwood\' or \'bonsai\'.');
    }
    if (funding === undefined) return ordinary(args as unknown as OrdinaryProposeArgs);
    const { funding: _funding, ...rest } = args;
    void _funding;
    return ordinary(rest as unknown as OrdinaryProposeArgs);
  }) as unknown as WalletClient['propose'];
}

const SENT_OPERATIONS = 1000;
/**
 * The account's PQ payments from the one journal, newest first. Reads the newest
 * SENT_OPERATIONS journal entries (ordinary and PQ alike) under one high-water mark, so
 * the newest operations are never the ones left out; the engine has no reader for a PQ
 * payment's mined height, confirmed value or fee, so those come from operations.get or
 * not at all. `inOrdinary` says whether a txid is in the account's ordinary history on
 * any page, so a payment is never counted twice.
 */
export async function pqSent(
  session: Session, accountId: string, inOrdinary: (txid: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<{ sent: PqSentEntry[]; sentTruncated: boolean }> {
  const op = signal ? { signal } : {};
  const ids: string[] = [];
  let highWater: string | undefined,
    truncated = false;
  for (;;) {
    const page = await session.payments.list({
      afterSequence: '0',
      limit: 200,
      accountId,
      newestFirst: true,
      ...(highWater ? { highWater } : {}),
      ...op,
    });
    if (highWater !== undefined && page.highWater !== highWater) throw protocol();
    // Each page sits strictly below the last: newest first, nothing read twice.
    let previous = amount(page.highWater) + 1n;
    for (const item of page.items) {
      const next = amount(item.sequence);
      if (next === 0n || next >= previous) throw protocol();
      previous = next;
      ids.push(item.operationId);
    }
    if (page.items.length < 200 || previous === 1n) break;
    if (ids.length >= SENT_OPERATIONS) {
      truncated = true;
      break;
    }
    highWater = (previous - 1n).toString();
  }
  const sent: PqSentEntry[] = [];
  for (const id of ids) {
    const stored = await session.pq.get({ operationId: id, ...op });
    if (!stored) continue;
    const { review, payment } = stored;
    if (payment?.state?.operationId !== id || !ROUTES.includes(review.route as PqRoute)
      || !isPqFunding(review.funding)) throw protocol();
    const txid = payment.state.steps[0]?.txid ?? null;
    const reviewed = review.origin === 'proposal' && review.recipient;
    sent.push(Object.freeze({
      operationId: id,
      txid: txid === null ? null : txId(txid),
      phase: payment.state.phase,
      route: review.route as PqRoute,
      funding: review.funding,
      recipient: reviewed
        ? Object.freeze({
            address: review.recipient!.address,
            receiver: review.recipient!.receiver as PqProposal['recipient']['receiver'],
            visibility: review.recipient!.visibility as PqProposal['recipient']['visibility'],
          })
        : null,
      recipientValue: reviewed && review.recipientValue !== undefined ? amount(review.recipientValue) : null,
      totalFee: reviewed && review.fee !== undefined ? amount(review.fee) : null,
      inOrdinaryHistory: txid !== null && await inOrdinary(txid),
    }));
  }
  return { sent, sentTruncated: truncated };
}
