// Bonsai (ZIP 333) sends through the wallet API (#453). Every decision is upstream's
// `WalletDb` behind pq_send_call / pq_send_sign; this module only shapes arguments, fetches
// the funding transactions the native side names, and converts hex to bytes.
//
// Broadcast is not here yet: upstream's pq_transparent_payment_for_broadcast needs a tonic
// client, so a send stops at a signed, verified payment.
import { failure, invalidArgument } from '../errors.js';
import { hex } from '../hash.js';
import type {
  BonsaiImportArgs, BonsaiPayment, BonsaiPaymentArgs, BonsaiPcztExport, BonsaiProposeArgs, BonsaiSignArgs,
  BonsaiSigned, LightClient, Op, TxId,
} from '../types.js';
import type { NativeBonsaiPayment } from './session.js';

/** The session's Bonsai send calls (host.ts `bonsai`). */
export interface BonsaiSendSession {
  propose(args: { accountId: string; to: string; amount: string } & Op): Promise<NativeBonsaiPayment>;
  sign(args: { paymentId: string; funding: string[]; mnemonic: Uint8Array; passphrase?: Uint8Array } & Op):
  Promise<{ paymentId: string; status: 'signed' }>;
  export(args: { paymentId: string } & Op): Promise<{ paymentId: string; pczt: string; funding: string[] }>;
  import(args: { paymentId: string; pczt: string; funding: string[] } & Op):
  Promise<{ paymentId: string; status: 'signed' }>;
  cancel(args: { paymentId: string } & Op): Promise<{ cancelled: boolean }>;
}

const PCZT_MAGIC = [0x50, 0x43, 0x5a, 0x54]; // "PCZT"
const PCZT_VERSION = 3;
const MAX_FUNDING = 256;

function bytes(text: unknown): Uint8Array {
  if (typeof text !== 'string' || text.length % 2 || !/^[0-9a-f]*$/.test(text)) {
    throw failure('PROTOCOL_MISMATCH', 'runtime', 'none', 'The runtime answered malformed bytes.');
  }
  return Uint8Array.from(text.match(/../g) ?? [], byte => parseInt(byte, 16));
}

function txids(value: unknown): TxId[] {
  if (!Array.isArray(value) || value.length > MAX_FUNDING) throw invalidArgument();
  return value.map((txid) => {
    if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/.test(txid)) throw invalidArgument();
    return txid as TxId;
  });
}

function paymentId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw invalidArgument();
  }
  return value;
}

/** Refuses anything but a PCZT v3 before it reaches the wallet (v2 / v4 are other formats). */
function pcztV3(value: unknown): string {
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

export function bonsaiSend(session: BonsaiSendSession, light: LightClient | undefined) {
  /** Raw funding transactions, hex, fetched over the light client in the order given. */
  const funding = async (ids: readonly TxId[], op: Op): Promise<string[]> => {
    if (ids.length === 0) return [];
    if (!light) {
      throw failure('OBSERVATION_UNAVAILABLE', 'authorization', 'configure', 'No light client is configured.');
    }
    const raw: string[] = [];
    for (const txid of ids) {
      const tx = await light.getTransaction({ txid, ...op });
      if (!tx) {
        throw failure('INPUT_UNAVAILABLE', 'authorization', 'sync', 'A funding transaction is unknown to the server.');
      }
      raw.push(hex(tx.raw));
    }
    return raw;
  };
  const op = (signal: AbortSignal | undefined): Op => signal ? { signal } : {};
  const signed = (reply: { paymentId: string; status: string }): BonsaiSigned => {
    if (reply.status !== 'signed') throw failure('PROTOCOL_MISMATCH', 'runtime', 'none', 'Unexpected sign reply.');
    return Object.freeze({ paymentId: reply.paymentId, status: 'signed' });
  };
  return {
    async propose(args: BonsaiProposeArgs, signal?: AbortSignal): Promise<BonsaiPayment> {
      const { accountId, to, amount } = args;
      if (typeof accountId !== 'string' || typeof to !== 'string') throw invalidArgument();
      const exact = typeof amount === 'bigint' && amount > 0n && amount < 1n << 63n;
      if (amount !== 'max' && !exact) throw invalidArgument();
      const p = await session.propose({ accountId, to, amount: amount.toString(), ...op(signal) });
      return Object.freeze({
        paymentId: p.paymentId,
        pczt: bytes(p.pczt),
        recipientValue: BigInt(p.recipientValue),
        changeValue: BigInt(p.changeValue),
        fee: BigInt(p.fee),
        funding: Object.freeze([...p.funding] as TxId[]),
        txVersion: p.txVersion,
        pcztVersion: p.pcztVersion,
      });
    },
    async sign(args: BonsaiSignArgs, signal?: AbortSignal): Promise<BonsaiSigned> {
      const id = paymentId(args.paymentId);
      const ids = txids(args.funding);
      if (!(args.mnemonic instanceof Uint8Array)
        || args.passphrase !== undefined && !(args.passphrase instanceof Uint8Array)) throw invalidArgument();
      const raw = await funding(ids, op(signal));
      return signed(await session.sign({
        paymentId: id,
        funding: raw,
        mnemonic: args.mnemonic,
        ...(args.passphrase === undefined ? {} : { passphrase: args.passphrase }),
        ...op(signal),
      }));
    },
    async exportPczt(args: BonsaiPaymentArgs, signal?: AbortSignal): Promise<BonsaiPcztExport> {
      const e = await session.export({ paymentId: paymentId(args.paymentId), ...op(signal) });
      const ids = Object.freeze([...e.funding] as TxId[]);
      return Object.freeze({ paymentId: e.paymentId, pczt: bytes(e.pczt), funding: ids });
    },
    async importPczt(args: BonsaiImportArgs, signal?: AbortSignal): Promise<BonsaiSigned> {
      const id = paymentId(args.paymentId);
      const pczt = pcztV3(args.pczt);
      const raw = await funding(txids(args.funding), op(signal));
      return signed(await session.import({ paymentId: id, pczt, funding: raw, ...op(signal) }));
    },
    async cancel(args: BonsaiPaymentArgs, signal?: AbortSignal): Promise<{ readonly cancelled: boolean }> {
      const r = await session.cancel({ paymentId: paymentId(args.paymentId), ...op(signal) });
      return Object.freeze({ cancelled: r.cancelled === true });
    },
  };
}
