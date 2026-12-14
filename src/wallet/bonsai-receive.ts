/**
 * Bonsai (ZIP 333 PQ transparent) receive-side discovery driver (#453).
 *
 * Upstream `WalletDb::sync_pq_transparent_account` decides every request (which receivers,
 * which heights, the index and chain checks) and stores what it finds; the native
 * `pq_history_call('sync', ...)` runs it against answers this driver already fetched and
 * lists the requests it still needs. This file only fetches those requests over the host
 * transport: it holds no protocol logic. A server without `pqTransparentSupport` is refused
 * with METHOD_NOT_SUPPORTED before any receiver is sent to it.
 */
import { failure } from '../errors.js';
import { requirePqTransparentSupport } from '../clients/light-server-observation.js';
import type {
  BonsaiBalance, BonsaiHistoryEntry, BonsaiReceipt, HeightRange, TxId, LightClient, Op, PublicTransaction,
} from '../types.js';

/** One compact block header; hashes are hex in protocol (internal) byte order. */
export interface BonsaiBlock { readonly height: number; readonly hash: string; readonly prevHash: string }
/** One indexed transaction: mined height and raw bytes (hex). */
export interface BonsaiRawTransaction { readonly height: number; readonly data: string }
/** The lightwalletd reads upstream PQ discovery makes, over the host transport. */
export interface BonsaiIndexSource {
  info(): Promise<{ readonly pqTransparentSupport: boolean; readonly chainName: string }>;
  block(height: number): Promise<BonsaiBlock>;
  blockRange(start: number, end: number): Promise<readonly BonsaiBlock[]>;
  addressTransactions(address: string, start: number, end: number): Promise<readonly BonsaiRawTransaction[]>;
}
export type { BonsaiBalance, BonsaiReceipt };
export type BonsaiSync
  = | { readonly status: 'complete'; readonly balance: BonsaiBalance; readonly history: readonly BonsaiReceipt[] }
  /** Keys `start..end` must be provisioned from the phrase first (`addresses.bonsai`). */
    | { readonly status: 'provision'; readonly start: number; readonly end: number };

type NativeRequest
  = | { id: string; method: 'getLightdInfo' }
    | { id: string; method: 'getBlock'; height: number }
    | { id: string; method: 'getBlockRange'; start: number; end: number }
    | { id: string; method: 'getTaddressTransactions'; address: string; start: number; end: number };
type NativeReply
  = | { status: 'needs'; requests: NativeRequest[] }
    | { status: 'complete'; balance: Record<string, unknown>; history: Record<string, unknown>[] }
    | { status: 'provision'; start: number; end: number };

/** Native `pq_history_call(op, input)` for one wallet handle; returns the JSON reply text. */
export type PqHistoryCall = (op: 'sync' | 'read', input: string) => string | Promise<string>;

const protocol = () => failure('PROTOCOL_MISMATCH', 'sync', 'configure', 'Invalid Bonsai discovery reply.');

function receipt(row: Record<string, unknown>): BonsaiReceipt {
  return {
    txid: String(row.txid),
    outputIndex: Number(row.outputIndex),
    keyIndex: Number(row.keyIndex),
    value: BigInt(String(row.value)),
    minedHeight: Number(row.minedHeight),
    spentBy: row.spentBy == null ? null : String(row.spentBy),
  };
}
export function bonsaiBalance(row: Record<string, unknown>): BonsaiBalance {
  return {
    tipHeight: Number(row.tipHeight),
    tipHash: String(row.tipHash),
    spendable: BigInt(String(row.spendable)),
    locked: BigInt(String(row.locked)),
    pending: BigInt(String(row.pending)),
    total: BigInt(String(row.total)),
  };
}

/**
 * Discovers the account's Bonsai receipts and balance. Each round fetches exactly the
 * requests upstream listed; upstream commits per round, so an interrupted sync resumes.
 */
export async function syncBonsaiReceive(
  source: BonsaiIndexSource,
  call: PqHistoryCall,
  accountId: string,
  maxRounds = 256,
): Promise<BonsaiSync> {
  const replies: Record<string, unknown> = {};
  // Checked up front so an unsupported server never learns a receiver.
  const info = await source.info();
  requirePqTransparentSupport(info);
  replies.info = { pqTransparentSupport: info.pqTransparentSupport, chainName: info.chainName };
  for (let round = 0; round < maxRounds; round++) {
    const reply = JSON.parse(await call('sync', JSON.stringify({ accountId, replies }))) as NativeReply;
    if (reply.status === 'complete') {
      return { status: 'complete', balance: bonsaiBalance(reply.balance), history: reply.history.map(receipt) };
    }
    if (reply.status === 'provision') return { status: 'provision', start: reply.start, end: reply.end };
    if (reply.status !== 'needs' || !Array.isArray(reply.requests) || reply.requests.length === 0) throw protocol();
    for (const request of reply.requests) {
      if (Object.hasOwn(replies, request.id)) throw protocol(); // answered yet asked again
      switch (request.method) {
        case 'getLightdInfo':
          replies[request.id] = replies.info;
          break;
        case 'getBlock':
          replies[request.id] = await source.block(request.height);
          break;
        case 'getBlockRange':
          replies[request.id] = await source.blockRange(request.start, request.end);
          break;
        case 'getTaddressTransactions':
          replies[request.id] = await source.addressTransactions(request.address, request.start, request.end);
          break;
        default: throw protocol();
      }
    }
  }
  throw failure('RESOURCE_LIMIT', 'sync', 'sync', 'Bonsai discovery did not converge.');
}

/** Stored Bonsai balance (null until discovery completes) and receipts; no server request. */
export async function readBonsaiReceive(call: PqHistoryCall, accountId: string): Promise<{
  readonly balance: BonsaiBalance | null; readonly history: readonly BonsaiReceipt[];
}> {
  const reply = JSON.parse(await call('read', JSON.stringify({ accountId }))) as {
    balance: Record<string, unknown> | null; history: Record<string, unknown>[];
  };
  return { balance: reply.balance === null ? null : bonsaiBalance(reply.balance), history: reply.history.map(receipt) };
}

/** Groups receipts by transaction: received where they landed, spent where `spentBy` names. */
export function bonsaiHistory(
  receipts: readonly BonsaiReceipt[], ordinary: ReadonlySet<string>,
): BonsaiHistoryEntry[] {
  const rows = new Map<string, { received: bigint; spent: bigint; minedHeight: number | null }>();
  const row = (txid: string) => rows.get(txid)
    ?? rows.set(txid, { received: 0n, spent: 0n, minedHeight: null }).get(txid)!;
  for (const r of receipts) {
    const into = row(r.txid);
    into.received += r.value;
    into.minedHeight = r.minedHeight;
    if (r.spentBy !== null) row(r.spentBy).spent += r.value;
  }
  return [...rows].map(([txid, r]) => Object.freeze({
    txid: txid as TxId, pool: 'bonsai' as const, ...r, inOrdinaryHistory: ordinary.has(txid),
  })).sort((a, b) => (b.minedHeight ?? Infinity) - (a.minedHeight ?? Infinity) || a.txid.localeCompare(b.txid));
}

const reverseHex = (hex: string) => hex.match(/../g)!.reverse().join('');
const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
type PqAddressRead = (args: { address: string } & HeightRange & Op) => AsyncIterable<PublicTransaction>;
/** The most blocks one compact-block stream covers (`LightClient.streamCompactBlocks`). */
const BLOCK_SPAN = 1024;

/**
 * The index reads upstream discovery makes, served by the wallet's light client. SDK-made
 * clients read Revision 2 receivers through `pqAddressTransactions`; a custom client gets
 * the address on its own `streamAddressTransactions`.
 */
export function lightBonsaiSource(
  light: LightClient,
  pqAddressTransactions: PqAddressRead | undefined,
  op: Op,
): BonsaiIndexSource {
  const blocks = async (start: number, end: number): Promise<BonsaiBlock[]> => {
    const result: BonsaiBlock[] = [];
    for (let from = start; from <= end; from += BLOCK_SPAN) {
      const to = Math.min(end, from + BLOCK_SPAN - 1);
      for await (const block of light.streamCompactBlocks({ fromHeight: from, toHeight: to, ...op })) {
        // Public hashes are display order; upstream compares protocol order.
        result.push({
          height: block.point.height, hash: reverseHex(block.point.hash), prevHash: reverseHex(block.previousHash),
        });
      }
    }
    if (result.length !== end - start + 1) throw protocol();
    return result;
  };
  return {
    async info() {
      const info = await light.getServerInfo(op);
      return {
        pqTransparentSupport: info.pqTransparentSupport === true, chainName: String(info.chainName ?? ''),
      };
    },
    async block(height) {
      const [block] = await blocks(height, height);
      return block!;
    },
    blockRange: blocks,
    async addressTransactions(address, start, end) {
      const read = pqAddressTransactions ?? (args => light.streamAddressTransactions(args));
      const result: BonsaiRawTransaction[] = [];
      for await (const tx of read({ address, fromHeight: start, toHeight: end, ...op })) {
        const height = tx.observation.inclusion?.height;
        if (tx.observation.state !== 'mined' || !Number.isInteger(height)
          || height! < start || height! > end) throw protocol();
        result.push({ height: height!, data: toHex(tx.raw) });
      }
      return result;
    },
  };
}
