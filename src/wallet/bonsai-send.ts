// Bonsai (ZIP 333) sends through the wallet API (#453). Every decision is upstream's
// `WalletDb` behind pq_send_call / pq_send_sign; this module only shapes arguments, fetches
// the funding transactions the native side names, and converts hex to bytes.
//
// Broadcast runs upstream's checked step (`pq_transparent_payment_for_broadcast_with`) over
// index answers this module fetches, exactly as bonsai-receive.ts drives discovery, then
// submits the returned bytes unchanged with `broadcastTransaction`.
import { failure, invalidArgument } from '../errors.js';
import { hex } from '../hash.js';
import { txId } from '../primitives.js';
import { requirePqTransparentSupport } from '../clients/light-server-observation.js';
import { lightBonsaiSource } from './bonsai-receive.js';
import type {
  BonsaiBroadcast, BonsaiCancelArgs, BonsaiImportArgs, BonsaiPayment, BonsaiPaymentArgs, BonsaiPcztExport,
  BonsaiProposeArgs, BonsaiSignArgs, BonsaiSigned, BroadcastReport, LightClient, Op, PublicClient, TxId,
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
  cancel(args: { paymentId: string; confirmNoExternalSignature: boolean } & Op): Promise<{ cancelled: boolean }>;
  broadcast(args: { paymentId: string; replies: string } & Op): Promise<Record<string, unknown>>;
}

type BroadcastRequest
  = | { id: string; method: 'getLightdInfo' }
    | { id: string; method: 'getBlock'; height: number }
    | { id: string; method: 'getLatestBlock' }
    | { id: string; method: 'getAddressUtxos'; addresses: string[] }
    | { id: string; method: 'getTransaction'; txid: string };

/** The broadcast check's reads plus the submission route. */
export type BonsaiSubmitter = Pick<LightClient | PublicClient, 'broadcastTransaction'>;

const reverseHex = (text: string) => (text.match(/../g) ?? []).reverse().join('');
const protocol = () => failure('PROTOCOL_MISMATCH', 'submission', 'none', 'Invalid Bonsai broadcast reply.');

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
  return value.map(txId);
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

/** One index read upstream's broadcast admission names, fetched over the light client. */
export type BonsaiIndexFetch = (request: Record<string, unknown>, op: Op) => Promise<unknown>;

/**
 * Fetches the index reads upstream's broadcast admission names (#453, #459). Hashes go in
 * protocol order. Holds no protocol logic: Rust decides every read and checks every answer.
 */
export function bonsaiIndexFetcher(client: LightClient): BonsaiIndexFetch {
  return (request, op) => fetchIndex(client, request as BroadcastRequest, op);
}

async function fetchIndex(client: LightClient, request: BroadcastRequest, op: Op): Promise<unknown> {
  {
    switch (request.method) {
      case 'getLightdInfo': {
        const info = await client.getServerInfo(op);
        const answer = {
          pqTransparentSupport: info.pqTransparentSupport === true, chainName: String(info.chainName ?? ''),
        };
        requirePqTransparentSupport(answer);
        return answer;
      }
      case 'getBlock':
        return lightBonsaiSource(client, undefined, op).block(request.height);
      case 'getLatestBlock': {
        const tip = await client.getTip(op);
        return { height: tip.height, hash: reverseHex(tip.hash) };
      }
      case 'getAddressUtxos': {
        if (request.addresses.length === 0) throw protocol();
        const utxos = await client.getAddressUtxos({ addresses: request.addresses as [string, ...string[]], ...op });
        return utxos.items.map(u => ({
          address: u.address,
          txid: reverseHex(u.txid),
          index: u.outputIndex,
          script: hex(u.script),
          valueZat: Number(u.value),
          height: u.minedHeight ?? 0,
        }));
      }
      case 'getTransaction': {
        const tx = await client.getTransaction({ txid: reverseHex(request.txid) as TxId, ...op });
        // Unknown or unmined: height 0 fails upstream's funding check, as lightwalletd answers.
        return { data: tx ? hex(tx.raw) : '', height: tx?.observation.inclusion?.height ?? 0 };
      }
      default: throw protocol();
    }
  }
}

export function bonsaiSend(
  session: BonsaiSendSession,
  light: LightClient | undefined,
  submitter: BonsaiSubmitter | undefined = light,
) {
  const fetchRequest = (request: BroadcastRequest, op: Op) => fetchIndex(light!, request, op);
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
    async cancel(args: BonsaiCancelArgs, signal?: AbortSignal): Promise<{ readonly cancelled: boolean }> {
      const confirmNoExternalSignature = args.confirmNoExternalSignature === true;
      const id = paymentId(args.paymentId);
      const r = await session.cancel({ paymentId: id, confirmNoExternalSignature, ...op(signal) });
      return Object.freeze({ cancelled: r.cancelled === true });
    },
    /**
     * Upstream lists the index reads its pre-broadcast checks need; they are fetched and the
     * call repeated until it returns the signed bytes. Nothing is recorded until every check
     * passes, and the submission is never retried here: a caller retries by calling again.
     */
    async broadcast(args: BonsaiPaymentArgs, signal?: AbortSignal, maxRounds = 8): Promise<BonsaiBroadcast> {
      const id = paymentId(args.paymentId);
      if (!light || !submitter) {
        throw failure('OBSERVATION_UNAVAILABLE', 'submission', 'configure', 'No light client is configured.');
      }
      const o = op(signal);
      const replies: Record<string, unknown> = {};
      for (let round = 0; round < maxRounds; round++) {
        const reply = await session.broadcast({ paymentId: id, replies: JSON.stringify(replies), ...o });
        if (reply.status === 'ready') {
          if (reply.paymentId !== id || typeof reply.txid !== 'string') throw protocol();
          const report: BroadcastReport = await submitter.broadcastTransaction({ bytes: bytes(reply.tx), ...o });
          if (report.txid !== reply.txid) throw protocol();
          if (report.outcome === 'rejected') {
            throw failure('SUBMISSION_REJECTED', 'submission', 'none',
              'The light server rejected the Bonsai payment.');
          }
          return Object.freeze({
            paymentId: id,
            txid: report.txid,
            outcome: report.outcome,
            sourceId: report.sourceId,
            observedAt: report.observedAt,
          });
        }
        const requests = reply.requests as BroadcastRequest[] | undefined;
        if (reply.status !== 'needs' || !Array.isArray(requests) || requests.length === 0) throw protocol();
        for (const request of requests) {
          if (Object.hasOwn(replies, request.id)) throw protocol(); // answered yet asked again
          replies[request.id] = await fetchRequest(request, o);
        }
      }
      throw failure('RESOURCE_LIMIT', 'submission', 'sync', 'Bonsai broadcast checks did not converge.');
    },
  };
}
