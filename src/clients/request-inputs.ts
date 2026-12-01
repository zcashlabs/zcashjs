import { admitSignal } from '../abort.js';
import { invalidArgument, failure, isZcashError } from '../errors.js';
import { snapshot, ownBytes } from './owned-plumbing.js';

// Input bounds shared by every client, so one client never accepts what another refuses (#124).
/** Consensus maximum transaction size (MAX_TX_SIZE_AFTER_SAPLING). */
export const MAX_TRANSACTION_BYTES = 2_000_000;
/** Addresses in one transparent query. */
export const MAX_ADDRESSES = 1000;
/** Subtree indexes run 0..2^16 (a depth-32 tree in depth-16 subtrees). */
export const SUBTREE_INDEX_LIMIT = 65536n;

/** Whether a subtree-roots request names a pool and a range inside the tree. */
export function subtreeRange(pool: unknown, startIndex: unknown, limit: unknown): boolean {
  return (pool === 'sapling' || pool === 'ironwood') && typeof startIndex === 'bigint'
    && startIndex >= 0n && startIndex < SUBTREE_INDEX_LIMIT
    && Number.isInteger(limit) && (limit as number) >= 1 && (limit as number) <= 1024
    && startIndex + BigInt(limit as number) <= SUBTREE_INDEX_LIMIT;
}

/** Capture broadcast bytes before a client handshake or custom callback can yield. */
export function broadcastInput(args: unknown) {
  const input = snapshot(args, ['bytes', 'signal']);
  const bytes = ownBytes(input.bytes, invalidArgument,
    () => failure('RESOURCE_LIMIT', 'query', 'configure', 'Client input exceeds limit.'), MAX_TRANSACTION_BYTES);
  const signal = input.signal;
  admitSignal(signal);
  return { bytes, ...(signal === undefined ? {} : { signal }) };
}

/** Own a bounded address list without invoking caller element getters. */
export function addressInput(args: unknown) {
  try {
    const input = snapshot(args, ['addresses', 'signal']);
    const values = input.addresses;
    if (!Array.isArray(values) || !values.length || values.length > MAX_ADDRESSES) throw invalidArgument();
    const read = (index: number): string => {
      const field = Object.getOwnPropertyDescriptor(values, String(index));
      if (!field || !Object.hasOwn(field, 'value') || typeof field.value !== 'string') throw invalidArgument();
      return field.value;
    };
    const addresses: [string, ...string[]] = [read(0)];
    for (let index = 1; index < values.length; index++) addresses.push(read(index));
    const signal = input.signal;
    admitSignal(signal);
    return { addresses, ...(signal === undefined ? {} : { signal }) };
  } catch (error) {
    throw isZcashError(error) ? error : invalidArgument();
  }
}
