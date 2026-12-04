// React Native light transport over the native core's HTTP/2 gRPC (#217): standard
// lightwalletd servers, no gRPC-Web proxy. zcash.js still encodes and decodes the
// messages; the native library (bindings/crates/native/src/grpc.rs) carries their bytes
// and owns the deadlines, which follow the gRPC-Web transport's: one per unary call,
// one per wait for the server's next stream message, and the mempool stream only until
// it opens. An abort cancels the native call, which resets its HTTP/2 stream. HTTP/2
// keepalive PINGs find a connection a network change left dead (#375): its calls, an
// open mempool stream too, fail with STATUS_14, a retryable TRANSPORT_ERROR here.
import type { LightUnaryMethod, LightStreamMethod, ZcashError } from '../types.js';
import type { NativeTransport } from '../runtime/platform.js';
import { failure, invalidArgument, isZcashError } from '../errors.js';
import { grpcStatusError } from './grpc-status.js';
import { currentAddListener, currentRemoveListener, signalAborted, waitFor, OwnAbortController } from '../abort.js';

export interface GrpcNativeOptions {
  readonly timeoutMs: number;
  readonly headers?: () => Promise<Readonly<Record<string, string>>>;
  readonly limits: { readonly messageBytes: number; readonly totalBytes: number };
}
type Args<M> = { method: M; request: Uint8Array; signal?: AbortSignal };

const unaryMethods = new Set<string>(['GetLatestBlock', 'GetLightdInfo', 'GetTransaction',
  'GetAddressUtxos', 'GetTaddressBalance', 'GetTreeState', 'SendTransaction']);
const streamMethods = new Set<string>(['GetSubtreeRoots', 'GetBlockRange', 'GetTaddressTransactions',
  'GetMempoolStream']);
const aborted = () => failure('ABORTED', 'transport', 'none', 'Request aborted.');
const timeout = () => failure('TIMEOUT', 'transport', 'none', 'Request timed out.', true);
const limit = () => failure('RESOURCE_LIMIT', 'transport', 'configure', 'gRPC byte or message limit exceeded.');
const transportError = (detail?: string) => failure('TRANSPORT_ERROR', 'transport', 'configure',
  'gRPC request failed.', false, undefined, undefined, undefined, detail);
const protocol = (detail?: string) => failure('PROTOCOL_MISMATCH', 'transport', 'configure', 'Invalid gRPC response.',
  false, undefined, undefined, undefined, detail);
const webEndpoint = () => failure('PROTOCOL_MISMATCH', 'transport', 'configure',
  'The endpoint serves gRPC-Web only: pass a streaming fetch as transportOptions.fetch to use gRPC-Web.',
  false, undefined, undefined, undefined, 'GRPC_WEB_ENDPOINT');

// ---- the call ABI's argument and result encoding (crates/native/src/wire.rs) --------

type Arg = string | number | Uint8Array | undefined;
function encode(args: readonly Arg[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const arg of args) {
    if (arg === undefined) parts.push(Uint8Array.of(0));
    else if (typeof arg === 'number') {
      const part = new Uint8Array(5);
      part[0] = 1;
      new DataView(part.buffer).setUint32(1, arg, true);
      parts.push(part);
    } else {
      const bytes = typeof arg === 'string' ? utf8(arg) : arg;
      const part = new Uint8Array(5 + bytes.length);
      part[0] = typeof arg === 'string' ? 2 : 3;
      new DataView(part.buffer).setUint32(1, bytes.length, true);
      part.set(bytes, 5);
      parts.push(part);
    }
  }
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
// The arguments are ASCII (URLs, method names, validated header JSON): no TextEncoder needed.
function utf8(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) throw invalidArgument();
    bytes[i] = code;
  }
  return bytes;
}
/** A call result: the value on success; a failed call throws its SDK error. */
function decode(bytes: Uint8Array): undefined | number | Uint8Array | string {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) throw protocol();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = bytes[1];
  let value: undefined | number | Uint8Array | string;
  if (tag === 0 && bytes.length === 2) value = undefined;
  else if (tag === 1 && bytes.length === 6) value = view.getUint32(2, true);
  else if ((tag === 2 || tag === 3) && bytes.length >= 6 && view.getUint32(2, true) === bytes.length - 6) {
    const body = bytes.subarray(6);
    if (tag === 3) value = body;
    else {
      // Spread in chunks: Hermes V1 throws RangeError past about 130k arguments (#381).
      value = '';
      for (let i = 0; i < body.length; i += 8192) value += String.fromCharCode(...body.subarray(i, i + 8192));
    }
  } else throw protocol();
  if (bytes[0] === 0) return value;
  if (bytes[0] === 1 && typeof value === 'string') throw nativeError(value);
  throw transportError(); // a native fault
}

// What failed, when it was the connection or the HTTP exchange rather than a status the
// server sent (#431): the native library's fixed vocabulary, never server text.
const nativeDetails = new Set(['DNS_FAILED', 'CONNECT_FAILED', 'TLS_FAILED', 'CONNECTION_LOST', 'HTTP_STATUS',
  'NOT_GRPC']);

/** The native error code of a failed call (`CODE` or `CODE:DETAIL`), as the SDK error. */
function nativeError(result: string): ZcashError {
  const at = result.indexOf(':');
  const code = at < 0 ? result : result.slice(0, at);
  const detail = at >= 0 && nativeDetails.has(result.slice(at + 1)) ? result.slice(at + 1) : undefined;
  const status = /^STATUS_([1-9]|1[0-6])$/.exec(code);
  if (status) return grpcStatusError(Number(status[1]), detail);
  switch (code) {
    case 'ABORTED': return aborted();
    case 'TIMEOUT': return timeout();
    case 'RESOURCE_LIMIT': return limit();
    case 'PROTOCOL_MISMATCH': return protocol(detail);
    case 'GRPC_WEB_ENDPOINT': return webEndpoint();
    case 'INVALID_ARGUMENT': return invalidArgument();
    default: return transportError(detail);
  }
}

/** Whether this native library carries gRPC (`identity().grpc`, from the #217 bindings). */
export function nativeGrpcAvailable(transport: NativeTransport): boolean {
  try {
    const identity = decode(transport.call(0, 'identity', new Uint8Array()));
    return typeof identity === 'string' && (JSON.parse(identity) as { grpc?: unknown }).grpc === true;
  } catch {
    return false;
  }
}

/** Extra request metadata under the Node transport's rule, as JSON for the native call. */
function metadata(supplied: unknown): string | undefined {
  if (!supplied || typeof supplied !== 'object'
    || ![null, Object.prototype].includes(Object.getPrototypeOf(supplied))) {
    throw invalidArgument();
  }
  const fields: Record<string, string> = {};
  let bytes = 0;
  for (const key of Reflect.ownKeys(supplied)) {
    const field = Object.getOwnPropertyDescriptor(supplied, key);
    const value: unknown = field && Object.hasOwn(field, 'value') ? field.value : undefined;
    if (typeof key !== 'string' || !/^[0-9a-z_.-]+$/.test(key) || /^(grpc-|content-)|-bin$/.test(key)
      || ['host', 'connection', 'te', 'user-agent'].includes(key)
      || typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) throw invalidArgument();
    bytes += key.length + value.length + 32;
    if (bytes > 8192) throw invalidArgument();
    fields[key] = value;
  }
  return Object.keys(fields).length ? JSON.stringify(fields) : undefined;
}

/** Releases streams their callers dropped, sooner than the idle cap; absent on runtimes without the API. */
const abandoned = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry<() => void>(release => release())
  : undefined;
/**
 * A stream its caller stops pulling is cancelled once it has gone unread this long. The
 * native deadlines time only waits for the server (and the mempool stream only until it
 * opens), so a dropped iterator would otherwise keep its call and HTTP/2 stream open until
 * the server ends it (#303). Applied with FinalizationRegistry too (Hermes V1, React Native
 * 0.84+): a finalizer runs only once a collection finds the iterator, which on Hermes can
 * take an old-generation collection, and never if something still references it (#343).
 */
export const STREAM_IDLE_MS = 5 * 60 * 1000;
const idle = () => failure('TIMEOUT', 'transport', 'none', 'Stream cancelled after 5 minutes unread.', true);

const KIND_UNARY = 0;
const KIND_STREAM = 1;
const KIND_UNTIL_OPEN = 2;

function messages(transport: NativeTransport, url: string, args: Args<string>, kind: number,
  options: GrpcNativeOptions): AsyncIterableIterator<Uint8Array> {
  // Rejects pending waits (the headers callback, a native next) as soon as the call stops.
  const controller = new OwnAbortController();
  let call: number | undefined;
  let stopped: ZcashError | undefined;
  let started = false,
    finished = false,
    busy = false;
  const buffered: Uint8Array[] = [];
  const onAbort = () => stop(aborted());
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  function disarm() {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  function arm() {
    if (kind === KIND_UNARY || finished || stopped) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      stop(idle());
    }, STREAM_IDLE_MS);
    (idleTimer as { unref?: () => void }).unref?.();
  }
  function release() {
    disarm();
    try {
      if (args.signal) currentRemoveListener.call(args.signal, 'abort', onAbort);
    } catch { /* Best effort on a caller-owned signal. */ }
    controller.abort();
    if (call !== undefined) {
      const id = call;
      call = undefined;
      try {
        transport.call(0, 'grpc_cancel', encode([id]));
      } catch { /* The call ends with the native library. */ }
    }
  }
  function stop(error: ZcashError) {
    if (stopped || finished) return;
    stopped = error;
    release();
  }
  const bounded = <T>(promise: PromiseLike<T> | T) => waitFor(promise, controller.signal, () => stopped ?? aborted());
  async function open() {
    let headers: string | undefined;
    if (options.headers) {
      let supplied: unknown;
      try {
        supplied = await bounded(Promise.resolve().then(() => options.headers!()));
      } catch {
        throw stopped ?? invalidArgument();
      }
      headers = metadata(supplied);
    }
    if (stopped) throw stopped;
    const id = decode(transport.call(0, 'grpc_open', encode([url, args.method, args.request, headers,
      options.timeoutMs, kind, options.limits.messageBytes, options.limits.totalBytes])));
    if (typeof id !== 'number') throw protocol();
    call = id;
  }
  async function pull(): Promise<IteratorResult<Uint8Array>> {
    if (!started) {
      started = true;
      if (args.signal) {
        currentAddListener.call(args.signal, 'abort', onAbort, { once: true });
        if (signalAborted.call(args.signal)) stop(aborted());
      }
      if (stopped) throw stopped;
      await open();
    }
    if (stopped) throw stopped;
    const next = buffered.shift();
    if (next) return { value: next, done: false };
    const batch = decode(await bounded(transport.start(0, 'grpc_next', encode([call]))));
    if (stopped) throw stopped;
    if (batch === undefined) return { value: undefined, done: true };
    if (!(batch instanceof Uint8Array)) throw protocol();
    // A batch of [u32 LE length][message]..., at least one message.
    const view = new DataView(batch.buffer, batch.byteOffset, batch.byteLength);
    for (let at = 0; at < batch.length;) {
      if (batch.length - at < 4) throw protocol();
      const length = view.getUint32(at, true);
      if (length > batch.length - at - 4) throw protocol();
      buffered.push(batch.slice(at + 4, at + 4 + length));
      at += 4 + length;
    }
    const first = buffered.shift();
    if (!first) throw protocol();
    return { value: first, done: false };
  }
  const stream: AsyncIterableIterator<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (finished) return { value: undefined, done: true };
      if (busy) throw invalidArgument();
      busy = true;
      disarm();
      try {
        const result = await pull();
        if (result.done) {
          finished = true;
          call = undefined; // The native call released itself at its end.
          release();
        } else arm();
        return result;
      } catch (error) {
        const outcome = stopped ?? (isZcashError(error) ? error : transportError());
        if (!stopped) stopped = outcome;
        finished = true;
        release();
        throw outcome;
      } finally {
        busy = false;
      }
    },
    async return() {
      if (!finished) {
        stop(aborted());
        finished = true;
      }
      return { value: undefined, done: true };
    },
  };
  // A caller that drops a stream without finishing it never pulls again: cancel its call
  // when the iterator is collected.
  abandoned?.register(stream, () => {
    if (!finished) stop(aborted());
  });
  return stream;
}

function admit<M extends string>(args: Args<M>, methods: Set<string>, limits: GrpcNativeOptions['limits']): Args<M> {
  if (!args || typeof args !== 'object' || !methods.has(args.method) || !(args.request instanceof Uint8Array)) {
    throw invalidArgument();
  }
  if (args.request.length > limits.messageBytes) throw limit();
  return { method: args.method, request: args.request.slice(), ...(args.signal ? { signal: args.signal } : {}) };
}

/** Internal byte profile over the native library; grpcAdapter owns retries and admission. */
export function createGrpcNativeTransport(transport: NativeTransport, url: string, options: GrpcNativeOptions) {
  return Object.freeze({
    async unary(args: Args<LightUnaryMethod>): Promise<Uint8Array> {
      const owned = admit(args, unaryMethods, options.limits);
      let result: Uint8Array | undefined;
      for await (const message of messages(transport, url, owned, KIND_UNARY, options)) {
        if (result) throw protocol();
        result = message;
      }
      if (!result) throw protocol();
      return result;
    },
    stream(args: Args<LightStreamMethod>): AsyncIterableIterator<Uint8Array> {
      const owned = admit(args, streamMethods, options.limits);
      return messages(transport, url, owned,
        owned.method === 'GetMempoolStream' ? KIND_UNTIL_OPEN : KIND_STREAM, options);
    },
  });
}
