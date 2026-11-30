// One classification of a node's answer to a broadcast, shared by the public (JSON-RPC)
// and light (gRPC SendTransaction) clients, which used to disagree (#114).
import type { BroadcastReport } from '../types.js';

/**
 * The outcome of a broadcast that the node answered with `code` (0 for success).
 * - -22 (deserialization) and -25 (verify error): the bytes were refused.
 * - -27: the node already has this exact transaction in a block, so it is known.
 * - Anything else (mempool duplicates, policy, warm-up, unknown codes): unknown, which
 *   sends a payment to reconciliation, never to a replacement transaction.
 */
export function broadcastOutcome(code: number): BroadcastReport['outcome'] {
  if (code === 0 || code === -27) return 'acknowledged';
  if (code === -22 || code === -25) return 'rejected';
  return 'unknown';
}
