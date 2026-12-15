import type { Proposal, WalletClient, Signer, PqProposal, BonsaiPhraseSigner, PendingPayment } from '../types.js';
import type { openWalletRuntime } from '../runtime/wallet.js';
import type { walletAccounts } from './accounts.js';
import { submissionSender, type WalletPayments } from './payments.js';
import { WalletProposals, proposalBinding, pcztArtifactBinding, isHistoricalProposal } from './proposals.js';
import { memorySignerAuthority } from './memory-signer.js';
import { walletSign, canAuthorize } from './sign.js';
import { boundedSigner } from '../signer.js';
import { pczt } from '../pczt.js';
import { snapshot } from '../clients/owned-plumbing.js';
import { operation } from '../clients/light-chain-reads.js';
import { failure, invalidArgument, isZcashError } from '../errors.js';
import { isPqFunding, isPqProposal, pqBinding, pqSignLocal } from './pq-payments.js';

/** Choose the existing local fused or explicit PCZT route; native code owns execution. */
export function walletExecute(
  wallet: Awaited<ReturnType<typeof openWalletRuntime>>,
  accounts: ReturnType<typeof walletAccounts>,
  proposals: WalletProposals,
  payments: WalletPayments,
  propose: (args: object) => Promise<unknown>,
): { send: (args: object) => Promise<PendingPayment>; shield: WalletClient['shield'] } {
  const sign = walletSign(proposals, wallet.session, accounts);
  async function finalizeWithCustomSigner(proposal: Proposal, signer: Signer, signal: AbortSignal) {
    if (proposal.steps.length !== 1) {
      throw failure(
        'PCZT_MULTI_STEP_UNSUPPORTED',
        'authorization',
        'correct-input',
        'Custom signing requires a single-step proposal.',
      );
    }
    const captured = boundedSigner(signer, wallet.session.pczt.maximum);
    const capabilities = await captured.getCapabilities({ signal });
    let artifact = await proposals.build({ proposal, signal });
    const retained = await wallet.session.pczt.get({
      ...pcztArtifactBinding(artifact, wallet.session),
      signal,
    });
    if (!retained) throw failure('INVALID_PCZT', 'authorization', 'reopen', 'Retained artifact is unavailable.');
    const handle = await pczt.parse({
      bytes: retained.bytes,
      context: proposal.context,
      maxBytes: wallet.session.pczt.maximum,
      signal,
    });
    let proofFirst: boolean;
    try {
      const info = await pczt.inspect({ pczt: handle, signal });
      proofFirst = !canAuthorize(capabilities, info, 'zakura-signer-full/1');
      if (proofFirst
        && !canAuthorize(capabilities, { ...info, proofsComplete: true }, 'zakura-signer-full/1')) {
        throw failure(
          'SIGNER_CAPABILITY_MISMATCH',
          'authorization',
          'reattach-signer',
          'Signer cannot satisfy the retained transaction.',
        );
      }
    } finally {
      await handle.dispose();
    }
    if (proofFirst) artifact = await proposals.prove({ pczt: artifact, signal });
    artifact = await sign({ pczt: artifact, signer: captured, signal });
    if (!artifact.proofsComplete) artifact = await proposals.prove({ pczt: artifact, signal });
    await proposals.finalize({ pczt: artifact, signal });
  }

  async function ensureFinalized(proposal: Proposal, signer: Signer | undefined, signal: AbortSignal) {
    const state = await payments.operations.get({ operationId: proposal.operationId, signal });
    if (!state) throw failure('OPERATION_NOT_FOUND', 'proposal', 'reopen', 'Retained operation is unavailable.');
    const finalized = state.steps.length > 0 && state.steps.every(step => step.txid !== null);
    if (finalized) return;
    if (state.steps.some(step => step.txid !== null)) {
      throw failure(
        'RECOVERY_REQUIRED',
        'finalization',
        'reopen',
        'Finalized operation is incomplete.',
      );
    }
    // An operation reviewed before a preset rebind is never signed: refuse before any signer,
    // custom or memory, is consulted (#482). Its finalized replay above still resumes.
    if (isHistoricalProposal(proposal, wallet.session)) {
      throw failure('STALE_PROPOSAL', 'proposal', 'review-new-proposal',
        'This operation was reviewed under a superseded network schedule; abandon it and propose again.',
        false, undefined, undefined, proposal.operationId);
    }
    const signerForAccount = signer ?? accounts.attachedSigner(proposal.accountIds[0]);
    if (!signerForAccount) {
      throw failure(
        'SIGNER_REQUIRED',
        'authorization',
        'reattach-signer',
        'A signer is required.',
      );
    }
    const authority = memorySignerAuthority(signerForAccount);
    if (authority) {
      await proposals.execute(wallet, authority, { proposal, signal });
      return;
    }
    await finalizeWithCustomSigner(proposal, signerForAccount, signal);
  }

  /** A PQ operation's local signing, once: a signed operation is never signed again (#459). */
  async function ensurePqSigned(
    proposal: PqProposal, signer: Signer | undefined, bonsaiSigner: BonsaiPhraseSigner | undefined,
    signal: AbortSignal,
  ) {
    const state = await payments.operations.get({ operationId: proposal.operationId, signal });
    if (!state) throw failure('OPERATION_NOT_FOUND', 'proposal', 'reopen', 'Retained operation is unavailable.');
    if (state.steps.length > 0 && state.steps.every(step => step.txid !== null)) return;
    await pqSignLocal(wallet, id => accounts.attachedSigner(id), proposal, { signer, bonsaiSigner }, signal);
  }

  async function execute(
    kind: 'send' | 'shield',
    args: object,
  ) {
    const input = snapshot(args, kind === 'send'
      ? ['proposal', 'accountId', 'to', 'amount', 'memo', 'payments', 'idempotencyKey', 'maxFee', 'signer', 'signal',
          'funding', 'allowBonsaiRecipient', 'allowTransparentRecipient', 'bonsaiSigner', 'bonsai']
      : ['accountId', 'fromAddresses', 'toPool', 'threshold', 'idempotencyKey', 'maxFee', 'signer', 'signal']) as
      unknown as Record<string, unknown> & { signer?: Signer; signal?: AbortSignal; bonsaiSigner?: BonsaiPhraseSigner };
    const { signer, signal, bonsaiSigner, bonsai, ...intent } = input,
      sender = submissionSender(bonsai),
      pending = operation(signal);
    let proposal: Proposal | PqProposal | undefined;
    try {
      pending.check();
      wallet.session.check();
      const supplied = Object.hasOwn(intent, 'proposal');
      if (supplied ? isPqProposal(intent.proposal) : isPqFunding(intent.funding)) {
        // A post-quantum payment (#459): explicit funding or a PQ proposal, never inferred.
        if (supplied) {
          if (Object.keys(intent).some(key => key !== 'proposal')) throw invalidArgument();
          proposal = await pqBinding(wallet.session, intent.proposal as PqProposal, pending.signal);
        } else {
          if (sender !== undefined && (intent.funding !== 'bonsai' || intent.accountId !== sender)) {
            throw invalidArgument();
          }
          proposal = await propose({ ...intent, signal: pending.signal }) as PqProposal;
        }
        if (sender !== undefined && (proposal.funding !== 'bonsai' || proposal.accountIds[0] !== sender)) {
          throw invalidArgument();
        }
        await ensurePqSigned(proposal, signer, bonsaiSigner, pending.signal);
        pending.check();
        return await payments.dispatch({
          operationId: proposal.operationId, origin: 'send', sender, signal: pending.signal,
        });
      }
      if (bonsaiSigner !== undefined || sender !== undefined) throw invalidArgument();
      if ('proposal' in intent) {
        if (Object.keys(intent).some(key => key !== 'proposal')) throw invalidArgument();
        proposalBinding(intent.proposal as Proposal, wallet.session);
        proposal = intent.proposal as Proposal;
      } else {
        proposal = await propose(
          {
            ...intent,
            ...(kind === 'shield' ? { kind: 'shield' as const } : {}),
            signal: pending.signal,
          },
        ) as Proposal;
      }
      await ensureFinalized(proposal as Proposal, signer, pending.signal);
      pending.check();
      return await payments.dispatch({ operationId: proposal.operationId, origin: kind, signal: pending.signal });
    } catch (error) {
      if (proposal && isZcashError(error) && error.operationId === undefined) {
        const state = await (async () => payments.operations.get({ operationId: proposal!.operationId }))()
          .catch(() => null); // a closed wallet throws synchronously; keep the original error
        const enriched = failure(
          error.code,
          error.stage,
          error.recovery,
          error.message,
          error.retryable,
          error.syncStatus,
          state ?? undefined,
          proposal.operationId,
          error.detail,
        );
        const receipt = wallet.session.completion(error);
        if (receipt?.completion === 'committed') wallet.session.committed(enriched, receipt.value);
        throw enriched;
      }
      throw error;
    } finally {
      pending.close();
    }
  }
  return {
    send: (args: object) => execute('send', args),
    shield: args => execute('shield', args),
  };
}
