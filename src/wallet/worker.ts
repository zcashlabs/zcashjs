import type { ErrorCode, ErrorInfo } from '../types.js';
import { errorMessage, failure, isZcashError, errorTag } from '../errors.js';
import { WalletSession } from './session.js';
import type { Completion, InitializedViews, InitializedSigners } from './session.js';

import { commands, walletCommands, signerCommands, mnemonicCommand, bonsaiSendCommand } from './commands.js';
import type { WalletCommand } from './commands.js';
export type { WalletCommand } from './commands.js';
export { mnemonicCommand } from './commands.js';
export interface WalletReply {
  readonly id: number;
  readonly completion: Completion;
  readonly invalid: boolean;
  readonly outcome: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: ErrorInfo };
}
/** Only SDK-owned plain structured-clone secret buffers reach this cleanup. */
export function clearMnemonic(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const args = value as Record<string, unknown>;
  for (const key of ['mnemonic', 'passphrase']) if (args?.[key] instanceof Uint8Array) args[key].fill(0);
}

const nativeCodes: Record<string, ErrorCode> = {
  NOT_FINALIZED: 'NOT_FINALIZED',
  // Bonsai (ZIP 333) sends (#453): proposal_create refuses a PQ-only recipient, and the
  // saved-payment steps answer these for their own causes.
  BONSAI_SEND_REQUIRED: 'BONSAI_SEND_REQUIRED',
  // PQ operations (#459): the runtime's tag stays in `detail`.
  RECIPIENT_CONSENT_REQUIRED: 'INVALID_ARGUMENT', // pass allowBonsaiRecipient for a PQ-only recipient
  CONFIRMATION_REQUIRED: 'INVALID_ARGUMENT', // pass confirmNoExternalSignature for an exported request
  UNSUPPORTED_ROUTE: 'UNSUPPORTED_POOL',
  EXTERNAL_SIGNING_UNSUPPORTED: 'METHOD_NOT_SUPPORTED',
  FUNDING_EVIDENCE_REQUIRED: 'SYNC_REQUIRED', // Bonsai discovery retains the funding transactions
  NOT_FOUND: 'NOT_FOUND',
  ALREADY_SIGNED: 'ALREADY_SIGNED',
  INPUT_UNAVAILABLE: 'INPUT_UNAVAILABLE',
  SIGNATURE_INVALID: 'SIGNATURE_INVALID',
  CHANGE_UNAVAILABLE: 'CHANGE_UNAVAILABLE',
  INVALID_ADDRESS: 'INVALID_ARGUMENT',
  PAYMENT_BLOCKED: 'PAYMENT_BLOCKED',
  TRANSACTION_EXPIRED: 'TRANSACTION_EXPIRED',
  SUBMISSION_REJECTED: 'SUBMISSION_REJECTED',
  SUBMISSION_UNKNOWN: 'SUBMISSION_UNKNOWN',
  PROVING_MATERIAL_REQUIRED: 'PROVING_MATERIAL_REQUIRED',
  PROOF_FAILED: 'PROOF_FAILED',
  ASSET_INTEGRITY: 'ASSET_INTEGRITY',
  ASSET_UNAVAILABLE: 'ASSET_UNAVAILABLE',
  NOTHING_TO_SHIELD: 'NOTHING_TO_SHIELD',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INSUFFICIENT_FUNDS: 'INSUFFICIENT_FUNDS',
  FEE_LIMIT_EXCEEDED: 'FEE_LIMIT_EXCEEDED',
  STALE_PROPOSAL: 'STALE_PROPOSAL',
  INPUT_LOCKED: 'INPUT_LOCKED',
  PCZT_MULTI_STEP_UNSUPPORTED: 'PCZT_MULTI_STEP_UNSUPPORTED',
  OPERATION_NOT_FOUND: 'OPERATION_NOT_FOUND',
  INVALID_PCZT: 'INVALID_PCZT',
  ROLE_PRECONDITION: 'ROLE_PRECONDITION',
  UNSUPPORTED_VERSION: 'UNSUPPORTED_VERSION',
  UNSUPPORTED_POOL: 'UNSUPPORTED_POOL',
  PCZT_ASSOCIATION_MISMATCH: 'PCZT_ASSOCIATION_MISMATCH',
  RESOURCE_LIMIT: 'RESOURCE_LIMIT',
  // A scan batch over a native count, byte or commitment budget; sync retries it smaller (#355).
  SCAN_BATCH_LIMIT: 'RESOURCE_LIMIT',
  STALE_REVISION: 'CURSOR_STALE',
  CURSOR_STALE: 'CURSOR_STALE',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
  OPERATION_PENDING: 'ACCOUNT_BUSY',
  // Private retrieval (#88): a failed or stale PIR exchange, and a task the host misdrove.
  TRANSPORT_ERROR: 'TRANSPORT_ERROR',
  PIR_STALE: 'TRANSPORT_ERROR',
  PIR_PROTOCOL: 'PROTOCOL_MISMATCH',
  PIR_REVISION: 'TRANSPORT_ERROR',
  PIR_UPGRADE_REQUIRED: 'PROTOCOL_MISMATCH',
  // Enhance on the browser WASM wallet, which lacks the clock its client needs.
  PIR_UNAVAILABLE: 'RUNTIME_UNAVAILABLE',
  TASK_STALLED: 'PROTOCOL_MISMATCH',
  TASK_FINISHED: 'PROTOCOL_MISMATCH',
  INVALID_MNEMONIC: 'INVALID_MNEMONIC',
  ENTROPY_UNAVAILABLE: 'ENTROPY_UNAVAILABLE',
  ACCOUNT_KEY_MISMATCH: 'ACCOUNT_KEY_MISMATCH',
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
  MISSING_AUTHORITY: 'RECEIVER_UNAVAILABLE',
  ACCOUNT_NOT_SPENDABLE: 'FULL_VIEWING_KEY_REQUIRED',
  UNSUPPORTED_HD_POOLS: 'UNSUPPORTED_POOL',
  UNSUPPORTED_STORED_ADDRESS: 'STORAGE_ERROR',
  MIGRATION_REQUIRED: 'MIGRATION_REQUIRED',
  SIGNER_MISMATCH: 'ACCOUNT_KEY_MISMATCH',
  SIGNER_CAPABILITY_MISMATCH: 'SIGNER_CAPABILITY_MISMATCH',
  ACCOUNT_INDEX_EXHAUSTED: 'RESOURCE_LIMIT',
  METHOD_NOT_SUPPORTED: 'METHOD_NOT_SUPPORTED',
  CHAIN_MISMATCH: 'PROTOCOL_MISMATCH',
  SCAN_FAILED: 'PROTOCOL_MISMATCH',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_VIEWING_KEY: 'INVALID_ARGUMENT',
  INVALID_BIRTHDAY: 'INVALID_ARGUMENT',
  INCOHERENT_BIRTHDAY: 'NETWORK_MISMATCH',
  NETWORK_MISMATCH: 'NETWORK_MISMATCH',
  ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND',
  ACCOUNT_COLLISION: 'ACCOUNT_COLLISION',
  INCOMING_ONLY_WALLET_UNSUPPORTED: 'INCOMING_ONLY_WALLET_UNSUPPORTED',
  RECEIVER_UNAVAILABLE: 'RECEIVER_UNAVAILABLE',
  ADDRESS_UNAVAILABLE: 'RECEIVER_UNAVAILABLE',
  ADDRESS_INDEX_REUSE: 'ADDRESS_ALREADY_EXPOSED',
  ADDRESS_GAP_LIMIT: 'DISCOVERY_RANGE_UNSAFE',
  SYNC_REQUIRED: 'SYNC_REQUIRED',
  STORAGE_ERROR: 'STORAGE_ERROR',
  STORAGE_BUSY: 'STORAGE_BUSY',
  STORAGE_CLOSE_FAILED: 'STORAGE_ERROR',
  INVALID_ACCOUNT_METADATA: 'STORAGE_ERROR',
  INVALID_STORED_ADDRESS: 'STORAGE_ERROR',
  VIEWING_SCHEMA_REQUIRED: 'MIGRATION_REQUIRED',
  POOL_UNAVAILABLE: 'UNSUPPORTED_POOL',
  UNSUPPORTED_VIEWING_COMPONENT: 'UNSUPPORTED_POOL',
  UNSUPPORTED_POOL_PROJECTION: 'UNSUPPORTED_POOL',
  UNSUPPORTED_ADDRESS_FORMAT: 'INVALID_ARGUMENT',
  ADDRESS_REQUEST_INCOMPLETE: 'INVALID_ARGUMENT',
  STALE_HANDLE: 'STALE_HANDLE',
  ABORTED: 'ABORTED',
  CLOSED: 'CLOSED',
};
export const walletErrorCodes: ReadonlySet<string> = new Set(
  [...Object.values(nativeCodes), 'RUNTIME_UNAVAILABLE', 'SIGNER_MISMATCH'],
);

/** @internal Exported for tests. */
export function errorInfo(error: unknown, command: WalletCommand): { error: ErrorInfo; invalid: boolean } {
  const tag = isZcashError(error) ? undefined : errorTag(error);
  let code: ErrorCode | undefined;
  if (isZcashError(error)) code = error.code;
  else if (tag !== undefined && Object.hasOwn(nativeCodes, tag)) code = nativeCodes[tag];
  const definition = commands[command];
  if (definition.proposal && code === 'CURSOR_STALE') code = 'STALE_PROPOSAL';
  // A Bonsai payment's phrase or signer owns none of its inputs: not a damaged account.
  if (tag === 'SIGNER_MISMATCH' && bonsaiSendCommand(command)) code = 'SIGNER_MISMATCH';
  // Preserve conservative invalidation for native invariant/persisted-data failures.
  // Missing authority during import is a rejected pool request, not damaged storage.
  const invariant = ['ACCOUNT_KEY_MISMATCH', 'PROTOCOL_MISMATCH', 'ACCOUNT_NOT_SPENDABLE',
    'UNSUPPORTED_STORED_ADDRESS', 'MIGRATION_REQUIRED'].includes(tag ?? '');
  const invalid = code === undefined || invariant || code === 'STALE_HANDLE' && !definition.signer
    || tag === 'MISSING_AUTHORITY' && command !== 'account_import';
  code ??= 'RUNTIME_UNAVAILABLE';
  const storage = ['STORAGE_ERROR', 'STORAGE_BUSY', 'MIGRATION_REQUIRED'].includes(code);
  const sync = definition.stage === 'sync';
  const stage: ErrorInfo['stage'] = invalid
    ? 'runtime'
    : storage
      ? 'storage'
      : code === 'INVALID_ARGUMENT'
        ? 'validation'
        : definition.stage;
  // A busy store is a transient lock held elsewhere: retry, nothing to reopen (#125).
  // A busy store is a lock held elsewhere; a transport error is an outage. Both pass.
  const busy = (code === 'STORAGE_BUSY' || code === 'TRANSPORT_ERROR') && !invalid;
  // An unsupported capability (server, signer route) is fixed by configuration, as the
  // SDK's own METHOD_NOT_SUPPORTED refusals say (#455 I10).
  const recovery: ErrorInfo['recovery'] = code === 'RESOURCE_LIMIT' || code === 'METHOD_NOT_SUPPORTED' && !invalid
    ? 'configure'
    : busy
      ? 'none'
      : invalid || storage
        ? 'reopen'
        : code === 'SYNC_REQUIRED' || code === 'INPUT_UNAVAILABLE'
          || sync && ['CURSOR_STALE', 'PROTOCOL_MISMATCH'].includes(code)
          ? 'sync'

          : code === 'STALE_PROPOSAL'
            ? 'review-new-proposal'
            : code === 'ABORTED' || code === 'CLOSED' ? 'none' : 'correct-input';
  // The runtime's own tag, when the public code groups several causes (#125).
  // Only the runtime's own vocabulary, never a foreign message that happens to be upper case.
  const detail = typeof tag === 'string' && tag !== code && Object.hasOwn(nativeCodes, tag) ? tag : undefined;
  return {
    error: { code, stage, recovery, retryable: busy, message: errorMessage(code), ...(detail ? { detail } : {}) },
    invalid,
  };
}

/** Called only after the packaged worker initializes its actual Rust storage owner. */
export function installWalletWorker(
  owner: InitializedViews | undefined,
  port: MessagePort,
  ownerInvalid: () => boolean = () => false,
  signers?: InitializedSigners,
): void {
  const session = owner ? new WalletSession(owner) : undefined;
  const calls: Partial<Record<WalletCommand, (...args: never[]) => unknown>> = {};
  if (signers) {
    for (const [name, definition] of Object.entries(signerCommands)) {
      calls[name as keyof typeof signerCommands] = definition.select(signers);
    }
  }
  let lastId = 0,
    closed = false;
  port.onmessage = async ({ data: raw }: MessageEvent<unknown>) => {
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
    let command: WalletCommand = 'close';
    try {
      if (!data || typeof data.id !== 'number' || !Number.isSafeInteger(data.id) || data.id <= lastId
        || typeof data.command !== 'string'
        || !Object.hasOwn(session ? walletCommands : signerCommands, data.command)
        || typeof data.args !== 'object'
        || data.args === null
        || Array.isArray(data.args) || Object.keys(data).sort().join(',') !== 'args,command,id') {
        throw failure('INVALID_ARGUMENT', 'validation', 'correct-input', 'Invalid wallet request.');
      }
      lastId = data.id;
      command = data.command as WalletCommand;
      if (closed) throw failure('CLOSED', 'runtime', 'none', 'Wallet session is closed.');
      if (command === 'close') closed = true;
      // Native code validates command arguments; the router admits only the envelope.
      const value: unknown = session
        ? command === 'close'
          ? await session.close()
          : await session.invoke(
              command as keyof typeof walletCommands, data.args as Parameters<WalletSession['invoke']>[1],
            )
        : await Reflect.apply(calls[command]!, calls, [data.args]);
      port.postMessage({
        id: data.id,
        completion: commands[command].write ? 'committed' : 'none',
        invalid: false,
        outcome: { ok: true, value },
      } satisfies WalletReply);
    } catch (error) {
      const info = errorInfo(error, command);
      info.invalid ||= ownerInvalid();
      if (info.invalid) closed = true;
      const completion = session
        ? typeof error === 'object' && error !== null
          ? session.completion(error) ?? 'unknown'
          : 'unknown'
        : info.invalid ? 'unknown' : 'none';
      port.postMessage({ id: data?.id, completion, invalid: info.invalid, outcome: { ok: false, error: info.error } });
    } finally {
      if (mnemonicCommand(data?.command)) clearMnemonic(data?.args);
    }
  };
  port.start();
}
