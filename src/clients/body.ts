import { failure } from '../errors.js';
import type { FetchLike, FetchLikeBody, FetchLikeResponse } from '../types.js';

/** Reader over a fetch response body. Streaming bodies are read incrementally;
 * implementations without ReadableStream bodies (e.g. React Native's default fetch)
 * are read once with arrayBuffer() and delivered as a single chunk.
 */
export type ReadResult = Awaited<ReturnType<ReturnType<FetchLikeBody['getReader']>['read']>>;
export interface BodyReader {
  read(): Promise<ReadResult>;
  cancel(): void;
}

export function streamingUnavailable() {
  return failure('RUNTIME_UNAVAILABLE', 'transport', 'configure',
    'Streaming responses require a fetch implementation with ReadableStream bodies (transportOptions.fetch).');
}

/**
 * The SDK asks fetch for `redirect: 'error'`, but React Native's default fetch (XHR) follows
 * redirects natively and ignores it. Refuse a response the platform reports as redirected,
 * or whose final URL differs from the requested one, where the fetch exposes them (#303).
 */
export function refuseRedirect(response: FetchLikeResponse, requested: string): void {
  let redirected = false;
  try {
    const final: unknown = response.url;
    redirected = response.redirected === true
      || (typeof final === 'string' && final !== '' && withoutHash(final) !== withoutHash(requested));
  } catch { /* A response without usable fields cannot report a redirect. */ }
  if (redirected) {
    throw failure('TRANSPORT_ERROR', 'transport', 'configure',
      'The endpoint answered with a redirect, which the SDK refuses: configure the final URL.');
  }
}
function withoutHash(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}

function overLimit() {
  return failure('RESOURCE_LIMIT', 'transport', 'configure', 'Response exceeds the configured byte limit.');
}

// Buffered bodies are delivered in slices, so per-chunk caps meant for streams do not
// reject a large buffered response that the total limits allow (#116).
const SLICE = 64 * 1024;

/** Returns undefined when the response carries no body at all. `maxBytes` bounds a body
 * that must be buffered: a declared Content-Length over it is refused before reading.
 * A buffered body without one is held by the platform's fetch before it reaches the
 * SDK, so only a streaming fetch bounds memory against an untrusted server (#116).
 */
export function bodyReader(response: FetchLikeResponse, streaming: boolean, maxBytes: number): BodyReader | undefined {
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    return {
      read: () => reader.read(),
      cancel() {
        void reader.cancel().catch(() => { });
        try {
          reader.releaseLock();
        } catch { /* Already released. */ }
      },
    };
  }
  if (streaming) throw streamingUnavailable();
  if (typeof response.arrayBuffer !== 'function') return undefined;
  let declared: string | null | undefined;
  try {
    declared = response.headers?.get('content-length');
  } catch { /* No usable headers: rely on the checks after buffering. */ }
  if (declared != null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) throw overLimit();
  let pending: Promise<ArrayBuffer> | undefined;
  let bytes: Uint8Array | undefined;
  let offset = 0,
    done = false;
  return {
    async read() {
      if (done) return { done: true, value: undefined };
      if (!bytes) {
        pending ??= response.arrayBuffer();
        const buffer = await pending;
        if (done) return { done: true, value: undefined };
        if (buffer.byteLength > maxBytes) {
          done = true;
          throw overLimit();
        }
        bytes = new Uint8Array(buffer);
      }
      if (offset >= bytes.length) {
        done = true;
        return { done: true, value: undefined };
      }
      const value = bytes.subarray(offset, offset + SLICE);
      offset += value.length;
      return { done: false, value };
    },
    cancel() {
      done = true;
      bytes = undefined;
    },
  };
}

/** Selected fetch: the caller's implementation, or the global one at call time. */
export function selectFetch(supplied: FetchLike | undefined): FetchLike {
  const selected = supplied ?? (globalThis as { fetch?: FetchLike }).fetch;
  if (typeof selected !== 'function') {
    throw failure('RUNTIME_UNAVAILABLE', 'transport', 'configure', 'No fetch implementation is available.');
  }
  return selected;
}
