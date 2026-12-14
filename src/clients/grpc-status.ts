import type { ZcashError } from '../types.js';
import { failure } from '../errors.js';

// Only qualified adapters record wire status; arbitrary custom exceptions are not absence.
const notFound = new WeakSet<object>();
export function recordNotFound(error: ZcashError): ZcashError {
  notFound.add(error);
  return error;
}
export function isGrpcNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && notFound.has(error);
}

// OUT_OF_RANGE: the server has not indexed the requested height yet (#455). It stays a
// non-retryable TRANSPORT_ERROR; only a reader that knows the height exists (payment
// observation of a claimed inclusion) may treat it as a pending answer.
const outOfRange = new WeakSet<object>();
export function recordOutOfRange(error: ZcashError): ZcashError {
  outOfRange.add(error);
  return error;
}
export function isGrpcOutOfRange(error: unknown): boolean {
  return typeof error === 'object' && error !== null && outOfRange.has(error);
}

/** The SDK error for a non-OK gRPC status (1-16), as the gRPC-Web and native transports report it. */
export function grpcStatusError(code: number, detail?: string): ZcashError {
  if (code === 1) return failure('ABORTED', 'transport', 'none', 'Request aborted.');
  if (code === 4) return failure('TIMEOUT', 'transport', 'none', 'Request timed out.', true);
  if (code === 8) return failure('RESOURCE_LIMIT', 'transport', 'configure', 'gRPC byte limit exceeded.');
  const error = failure(code === 12 ? 'METHOD_NOT_SUPPORTED' : 'TRANSPORT_ERROR',
    'transport', 'configure', 'gRPC request failed.', code === 14, undefined, undefined, undefined, detail);
  return code === 5 ? recordNotFound(error) : code === 11 ? recordOutOfRange(error) : error;
}
