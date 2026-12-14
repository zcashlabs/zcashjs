// Deprecated `wallet.bonsai` send methods (#459): a thin shim over the one payment journal.
//
// `propose` makes a Bonsai-funded PQ operation (with the consent the old method implied:
// Bonsai and legacy transparent receivers) and exports its request, as the old method
// returned it. Its `paymentId` is the operation id, so every later step, `wallet.operations`
// and recovery after reopen see the same payment. A legacy payment UUID (from before #459)
// keeps the old native commands, which Rust maps onto the journal for associated payments.
import { failure, invalidArgument } from '../errors.js';
import type {
  BonsaiBroadcast, BonsaiCancelArgs, BonsaiImportArgs, BonsaiPayment, BonsaiPaymentArgs, BonsaiPcztExport,
  BonsaiProposeArgs, BonsaiSignArgs, BonsaiSigned, Op, PaymentState, PqProposal, PqSendIntent, TxId,
} from '../types.js';
import { txId } from '../primitives.js';
import type { bonsaiSend } from './bonsai-send.js';
import type { openWalletRuntime } from '../runtime/wallet.js';
import { isOperationId, pcztV3, pqExport, pqSignBonsai, protocol } from './pq-payments.js';

type Session = Awaited<ReturnType<typeof openWalletRuntime>>['session'];

export function bonsaiCompat(deps: {
  legacy: ReturnType<typeof bonsaiSend>;
  session: Session;
  propose: (args: PqSendIntent & Op) => Promise<PqProposal>;
  broadcast: (args: { operationId: string } & Op) => Promise<PaymentState>;
}) {
  const { legacy, session } = deps;
  const op = (signal: AbortSignal | undefined): Op => signal ? { signal } : {};
  const txids = (value: unknown) => {
    if (!Array.isArray(value) || value.length > 256) throw invalidArgument();
    return value.map(txId);
  };
  const exported = async (operationId: string, signal: AbortSignal | undefined) => {
    const out = await pqExport(session, { proposal: { operationId } as unknown as PqProposal, ...op(signal) });
    return out;
  };
  return {
    /** @deprecated wallet.propose({ funding: 'bonsai', allowBonsaiRecipient: true, ... }) */
    async propose(args: BonsaiProposeArgs, signal?: AbortSignal): Promise<BonsaiPayment> {
      const { accountId, to, amount } = args;
      if (typeof accountId !== 'string' || typeof to !== 'string') throw invalidArgument();
      const exact = typeof amount === 'bigint' && amount > 0n && amount < 1n << 63n;
      if (amount !== 'max' && !exact) throw invalidArgument();
      const proposal = await deps.propose({
        accountId,
        to,
        amount,
        funding: 'bonsai',
        allowBonsaiRecipient: true,
        allowTransparentRecipient: true,
        ...op(signal),
      });
      const request = await exported(proposal.operationId, signal);
      return Object.freeze({
        paymentId: proposal.operationId,
        pczt: request.bytes,
        recipientValue: proposal.recipientValue,
        changeValue: proposal.change.amount,
        fee: proposal.totalFee,
        funding: request.funding,
        txVersion: proposal.transactionVersion,
        pcztVersion: proposal.pcztVersion,
      });
    },
    /** @deprecated wallet.send({ proposal, bonsaiSigner: { mnemonic } }) */
    async sign(args: BonsaiSignArgs, signal?: AbortSignal): Promise<BonsaiSigned> {
      if (!isOperationId(args.paymentId)) return legacy.sign(args, signal);
      // The wallet retains the funding evidence; the old txid list is checked, not fetched.
      txids(args.funding);
      if (!(args.mnemonic instanceof Uint8Array)
        || args.passphrase !== undefined && !(args.passphrase instanceof Uint8Array)) throw invalidArgument();
      await pqSignBonsai(session, { operationId: args.paymentId }, {
        mnemonic: args.mnemonic, ...(args.passphrase === undefined ? {} : { passphrase: args.passphrase }),
      }, signal);
      return Object.freeze({ paymentId: args.paymentId, status: 'signed' });
    },
    /** @deprecated wallet.pczt.export({ proposal }) */
    async exportPczt(args: BonsaiPaymentArgs, signal?: AbortSignal): Promise<BonsaiPcztExport> {
      if (!isOperationId(args.paymentId)) return legacy.exportPczt(args, signal);
      const out = await exported(args.paymentId, signal);
      return Object.freeze({ paymentId: args.paymentId, pczt: out.bytes, funding: out.funding as readonly TxId[] });
    },
    /** @deprecated wallet.pczt.import({ operationId, bytes, kind: 'pq' }) */
    async importPczt(args: BonsaiImportArgs, signal?: AbortSignal): Promise<BonsaiSigned> {
      if (!isOperationId(args.paymentId)) return legacy.importPczt(args, signal);
      const pczt = pcztV3(args.pczt);
      txids(args.funding);
      await session.pq.import({ operationId: args.paymentId, pczt, ...op(signal) });
      return Object.freeze({ paymentId: args.paymentId, status: 'signed' });
    },
    /**
     * @deprecated wallet.operations.abandon({ operationId, confirmNoExternalSignature }).
     * An exported request is released only on the caller's own confirmation (#455 I12).
     */
    async cancel(args: BonsaiCancelArgs, signal?: AbortSignal): Promise<{ readonly cancelled: boolean }> {
      const confirm = args.confirmNoExternalSignature;
      if (confirm !== undefined && typeof confirm !== 'boolean') throw invalidArgument();
      if (!isOperationId(args.paymentId)) return legacy.cancel(args, signal);
      const value = await session.pq.cancel({
        operationId: args.paymentId, confirmNoExternalSignature: confirm === true, ...op(signal),
      });
      return Object.freeze({ cancelled: value.state.phase === 'abandoned' });
    },
    /** @deprecated wallet.broadcast({ operationId }): the shared submission journal. */
    async broadcast(args: BonsaiPaymentArgs, signal?: AbortSignal): Promise<BonsaiBroadcast> {
      let operationId = args.paymentId;
      if (!isOperationId(operationId)) {
        // A legacy payment backfilled into a PQ operation submits through the journal too;
        // one the engine never backfilled keeps its old path.
        if (typeof operationId !== 'string') throw invalidArgument();
        const found = await session.pq.paymentOperation({ paymentId: operationId, ...op(signal) });
        if (!found) return legacy.broadcast(args, signal);
        if (!isOperationId(found.operationId)) throw protocol();
        operationId = found.operationId;
      }
      const state = await deps.broadcast({ operationId, ...op(signal) });
      const step = state.steps[0];
      const attempt = step?.attempts.at(-1);
      if (!step?.txid || !attempt) {
        throw failure('PAYMENT_BLOCKED', 'submission', 'resume-operation',
          'No submission attempt was admitted; inspect the retained operation.', false, undefined, state);
      }
      if (attempt.outcome === 'rejected') {
        throw failure('SUBMISSION_REJECTED', 'submission', 'none', 'The light server rejected the Bonsai payment.',
          false, undefined, state);
      }
      return Object.freeze({
        paymentId: args.paymentId,
        txid: step.txid,
        outcome: attempt.outcome === 'acknowledged' ? 'acknowledged' : 'unknown',
        sourceId: attempt.sourceId,
        observedAt: attempt.completedAt ?? attempt.startedAt,
      });
    },
  };
}
