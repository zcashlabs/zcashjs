import { Buffer } from 'node:buffer';
import { types } from 'node:util';
import { Client, Metadata, connectivityState, credentials, status } from '@grpc/grpc-js';
import type { CustomLightTransport, LightUnaryMethod, LightStreamMethod, ZcashError } from '../types.js';
import { failure, invalidArgument, isZcashError } from '../errors.js';
import { isGrpcNotFound, recordNotFound, recordOutOfRange } from './grpc-status.js';
import { anySignal, releaseSignal } from '../abort.js';
import { grpcNodeKeepalive, isCalmOrigin, markCalmOrigin } from './grpc-node-keepalive.js';

const service = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/';
const revision = 'lightwire:5201109f4ea761fc0120af7976897f48fae320a6b25238f2cd5d4abe89d3b2db:d8d0c8aaa5ceec7d5dcc188ef25b04011df2ec0254901620fce982fc13aeb32d';
const unaryMethods = new Set(
  [
    'GetLatestBlock',
    'GetLightdInfo',
    'GetTransaction',
    'GetAddressUtxos',
    'GetTaddressBalance',
    'GetTreeState',
    'SendTransaction',
  ],
);
const streamMethods = new Set(['GetSubtreeRoots', 'GetBlockRange', 'GetTaddressTransactions', 'GetMempoolStream']);
const aborted = () => failure('ABORTED', 'transport', 'none', 'Request aborted.');
const timeout = () => failure('TIMEOUT', 'transport', 'none', 'Request timed out.', true);
/** Cancels streams their callers dropped; absent on runtimes without the API. */
const abandoned = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry<() => void>(release => release())
  : undefined;
const limit = () => failure('RESOURCE_LIMIT', 'transport', 'configure', 'gRPC byte or message limit exceeded.');
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const bufferOf = Object.getOwnPropertyDescriptor(typedArray, 'buffer')!.get!;
const offsetOf = Object.getOwnPropertyDescriptor(typedArray, 'byteOffset')!.get!;
const lengthOf = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!;
const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
type Args<M> = { method: M; request: Uint8Array; signal?: AbortSignal };
export interface GrpcNodeOptions {
  readonly sourceId: string;
  readonly timeoutMs: number;
  readonly headers?: () => Promise<Readonly<Record<string, string>>>;
  readonly limits?: { readonly messageBytes?: number; readonly totalBytes?: number; readonly messages?: number };
  /**
   * How long an unused channel stays open for reuse. 0 (default) closes the channel as
   * soon as no operation holds it. Reuse avoids a TCP+TLS handshake per request.
   */
  readonly channelIdleMs?: number;
}
function record(value: unknown, keys?: readonly string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || types.isProxy(value)
    || ![null, Object.prototype].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).some(key => typeof key !== 'string' || (keys && !keys.includes(key))
      || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'))) throw invalidArgument();
}
function integer(value: unknown, max: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) throw invalidArgument();
}
function normalize(error: unknown, wireStatus = false): ZcashError {
  if (isZcashError(error)) return error;
  const code = (error as { code?: number } | null)?.code;
  if (code === status.DEADLINE_EXCEEDED) return timeout();
  if (code === status.CANCELLED) return aborted();
  if (code === status.RESOURCE_EXHAUSTED) return limit();
  const result = failure(code === status.UNIMPLEMENTED ? 'METHOD_NOT_SUPPORTED' : 'TRANSPORT_ERROR',
    'transport', 'configure', 'gRPC request failed.', wireStatus && code === status.UNAVAILABLE);
  if (wireStatus && code === status.NOT_FOUND) return recordNotFound(result);
  return wireStatus && code === status.OUT_OF_RANGE ? recordOutOfRange(result) : result;
}

// grpc-js reports a call that a GOAWAY with an error code ended as if the server had reset
// its stream with that code: ENHANCE_YOUR_CALM (grpc-go's answer to too many PINGs) as
// RESOURCE_EXHAUSTED, others as INTERNAL. Such a status, arriving once the channel has lost
// its connection, is the lost connection: UNAVAILABLE, as the native transport reports
// any GOAWAY (#375, #401).
const resets: ReadonlySet<number> = new Set([
  status.RESOURCE_EXHAUSTED, status.INTERNAL, status.PERMISSION_DENIED, status.CANCELLED, status.UNKNOWN,
]);
function connectionLost(client: Client, origin: string, error: { code?: number }): { code?: number } {
  if (typeof error?.code !== 'number' || !resets.has(error.code)
    || client.getChannel().getConnectivityState(false) === connectivityState.READY) return error;
  if (error.code === status.RESOURCE_EXHAUSTED) markCalmOrigin(origin);
  return { code: status.UNAVAILABLE };
}

/** Node-only bounded protobuf adapter. No handshake, decoding, retries, or provider selection. */
export function createGrpcNodeTransport(url: string, options: GrpcNodeOptions): CustomLightTransport {
  let endpoint: URL;
  let sourceId: string,
    timeoutMs: number,
    channelIdleMs = 0,
    headers: GrpcNodeOptions['headers'];
  const limits = { messageBytes: 4 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, messages: 65536 };
  try {
    if (typeof url !== 'string' || /[\s\\?#]/.test(url) || !/^https?:\/\//.test(url)) throw invalidArgument();
    endpoint = new URL(url);
    if (endpoint.username || endpoint.password || endpoint.pathname !== '/') throw invalidArgument();
    record(options, ['sourceId', 'timeoutMs', 'headers', 'limits', 'channelIdleMs']);
    ({ sourceId, timeoutMs, headers } = options);
    if (options.channelIdleMs !== undefined) {
      if (options.channelIdleMs !== 0) integer(options.channelIdleMs, 600_000);
      channelIdleMs = options.channelIdleMs;
    }
    if (typeof sourceId !== 'string' || !sourceId.length || sourceId.length > 256) throw invalidArgument();
    integer(timeoutMs, 2147483647);
    if (headers !== undefined && typeof headers !== 'function') throw invalidArgument();
    if (options.limits !== undefined) {
      record(options.limits, Object.keys(limits));
      for (const key of Object.getOwnPropertyNames(options.limits) as (keyof typeof limits)[]) {
        const value = options.limits[key];
        integer(value, limits[key]);
        limits[key] = value;
      }
    }
  } catch {
    throw invalidArgument();
  }

  function admit<M extends string>(args: Args<M>, methods: Set<string>): Args<M> {
    try {
      record(args, ['method', 'request', 'signal']);
      if (!methods.has(args.method) || !types.isUint8Array(args.request)) throw invalidArgument();
      const buffer = bufferOf.call(args.request);
      if (types.isSharedArrayBuffer(buffer) || resizable?.call(buffer)) throw invalidArgument();
      const view = new Uint8Array(buffer, offsetOf.call(args.request), lengthOf.call(args.request));
      if (view.length > limits.messageBytes) throw limit();
      const request = new Uint8Array(view); // Own bytes before lazy dispatch.
      const signal = args.signal;
      if (signal !== undefined) {
        if (types.isProxy(signal) || Object.getPrototypeOf(signal) !== AbortSignal.prototype
          || Object.hasOwn(signal, 'aborted') || Object.hasOwn(signal, 'reason')) throw invalidArgument();
        signalAborted.call(signal);
      }
      return { method: args.method, request, ...(signal === undefined ? {} : { signal }) };
    } catch (error) {
      throw isZcashError(error) ? error : invalidArgument();
    }
  }

  // One channel is shared by concurrent and successive operations, and the mempool stream
  // has its own (below). Each operation holds a lease; a channel closes once unleased for
  // channelIdleMs (immediately when 0). A channel that saw a connection-level failure is
  // retired: it closes when its last lease ends and the next operation opens a fresh one,
  // on a new connection (each channel owns its connection: a local subchannel pool).
  //
  // Keepalive (#401, as #375 does natively): while a call is open, grpc-js PINGs the
  // connection every intervalMs and closes it if a PING goes unanswered for timeoutMs; the
  // calls on it fail with UNAVAILABLE, a retryable TRANSPORT_ERROR, and the channel retires.
  // A connection is not PINGed while no call is open (lightwalletd's grpc-go counts such
  // PINGs against the client), but once an interval passed unused, the next call to reuse
  // it PINGs at once. grpc-go closes a connection that receives more than three PINGs
  // within 5 minutes while the server sends nothing, and grpc-js cannot thin out its PINGs
  // as the native transport does. So the mempool stream, silent between transactions,
  // uses a channel of its own that PINGs every calmMs, and an origin that closes a
  // connection for too many PINGs anyway is PINGed every calmMs from then on.
  const origin = `${endpoint.hostname}:${endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80')}`;
  type Shared = {
    client: Client;
    silent: boolean;
    leases: number;
    retired: boolean;
    idle: ReturnType<typeof setTimeout> | undefined;
  };
  const shared: { calls?: Shared | undefined; silent?: Shared | undefined } = {};
  function lease(silent: boolean): Shared {
    const slot = silent ? 'silent' : 'calls';
    let entry = shared[slot];
    if (!entry || entry.retired) {
      const keepalive = grpcNodeKeepalive();
      entry = shared[slot] = {
        client: new Client(
          origin,
          endpoint.protocol === 'https:' ? credentials.createSsl() : credentials.createInsecure(),
          {
            'grpc.enable_retries': 0,
            'grpc.max_receive_message_length': limits.messageBytes,
            'grpc.max_send_message_length': limits.messageBytes,
            'grpc.enable_http_proxy': 0,
            'grpc.use_local_subchannel_pool': 1,
            'grpc.keepalive_time_ms': silent || isCalmOrigin(origin) ? keepalive.calmMs : keepalive.intervalMs,
            'grpc.keepalive_timeout_ms': keepalive.timeoutMs,
            'grpc.keepalive_permit_without_calls': 0,
          },
        ),
        silent,
        leases: 0,
        retired: false,
        idle: undefined,
      };
    }
    clearTimeout(entry.idle);
    entry.idle = undefined;
    entry.leases++;
    return entry;
  }
  function release(entry: Shared) {
    if (--entry.leases > 0) return;
    const close = () => {
      if (entry.leases > 0) return;
      const slot = entry.silent ? 'silent' : 'calls';
      if (shared[slot] === entry) shared[slot] = undefined;
      entry.client.close();
    };
    if (entry.retired || channelIdleMs === 0) close();
    else {
      entry.idle = setTimeout(close, channelIdleMs);
      (entry.idle as { unref?(): void }).unref?.(); // Never keeps the process alive.
    }
  }
  function retireOn(entry: Shared | undefined, error: unknown) {
    // Transport failures and timeouts may leave a broken connection; a record that does
    // not exist, a caller abort or a local limit says nothing about the channel.
    if (!entry || isGrpcNotFound(error)) return;
    const code = isZcashError(error) ? error.code : normalize(error).code;
    if (code === 'TRANSPORT_ERROR' || code === 'TIMEOUT' || code === 'METHOD_NOT_SUPPORTED') entry.retired = true;
  }

  function operation(signal?: AbortSignal, silent = false) {
    // Private dependent signals observe native cancellation, not caller-dispatched events.
    const dependent = signal === undefined ? undefined : anySignal([signal]);
    // Unary calls keep this one deadline; streams re-arm it for each wait (#115).
    const initial = Date.now() + timeoutMs;
    let deadline: number | undefined = initial;
    let stopped: ZcashError | undefined,
      held: Shared | undefined,
      call: { cancel(): void } | undefined;
    let rejectStop!: (error: ZcashError) => void;
    const interruption = new Promise<never>((_, reject) => {
      rejectStop = reject;
    });
    void interruption.catch(() => { });
    const stop = (error: ZcashError) => {
      if (stopped) return;
      stopped = error;
      rejectStop(error);
      cleanup();
    };
    const onAbort = () => stop(aborted());
    let timer = setTimeout(() => stop(timeout()), timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      dependent?.removeEventListener('abort', onAbort);
      // Unfollow the caller's signal now, not at GC (#341): Hermes defers WeakRef clearing.
      releaseSignal(dependent);
      call?.cancel();
      if (held) {
        const entry = held;
        held = undefined; // cleanup can run more than once (stop, then finally)
        release(entry);
      }
    }
    if (signal) {
      dependent!.addEventListener('abort', onAbort, { once: true });
      if (signalAborted.call(signal)) onAbort();
    }
    function check() {
      if (signal !== undefined && signalAborted.call(signal)) onAbort();
      if (!stopped && deadline !== undefined && Date.now() >= deadline) stop(timeout());
      if (stopped) throw stopped;
    }
    return {
      deadline: initial,
      cleanup,
      arm() {
        if (stopped) return;
        clearTimeout(timer);
        deadline = Date.now() + timeoutMs;
        timer = setTimeout(() => stop(timeout()), timeoutMs);
      },
      disarm() {
        clearTimeout(timer);
        deadline = undefined;
      },
      cancel: onAbort,
      check,
      async bounded<T>(promise: Promise<T>): Promise<T> {
        const value = await Promise.race([promise, interruption]);
        check();
        return value;
      },
      own(value: { cancel(): void }) {
        call = value;
      },
      async start() {
        check();
        const metadata = new Metadata();
        if (headers) {
          let supplied: unknown;
          try {
            supplied = await this.bounded(Promise.resolve().then(headers));
          } catch {
            check();
            throw invalidArgument();
          }
          record(supplied);
          let bytes = 0;
          for (const key of Object.getOwnPropertyNames(supplied)) {
            const value = supplied[key];
            if (!/^[0-9a-z_.-]+$/.test(key) || /^(grpc-|content-|:)|-bin$/.test(key)
              || ['host', 'connection', 'te', 'user-agent'].includes(key)
              || typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) throw invalidArgument();
            bytes += key.length + value.length + 32;
            if (bytes > 8192) throw invalidArgument();
            metadata.set(key, value);
          }
        }
        check();
        // Disposal stays inside the adapter: leases close idle channels without a
        // transport-level close in the custom transport contract.
        held = lease(silent);
        const client = held.client;
        return { client, metadata, lost: (error: { code?: number }) => connectionLost(client, origin, error) };
      },
      fail(error: unknown) {
        retireOn(held, error);
      },
    };
  }
  return Object.freeze({
    kind: 'custom-lightwallet',
    sourceId,
    protocolRevision: revision,
    async unary(args: Args<LightUnaryMethod>) {
      const owned = admit(args, unaryMethods),
        op = operation(owned.signal);
      try {
        const { client, metadata, lost } = await op.start();
        const response = await op.bounded(new Promise<Uint8Array>((resolve, reject) => {
          op.own(client.makeUnaryRequest(service + owned.method, Buffer.from, bytes => new Uint8Array(bytes),
            owned.request, metadata, { deadline: op.deadline }, (error, value) => {
              if (error) reject(normalize(lost(error), true));
              else if (value === undefined) {
                reject(
                  failure('PROTOCOL_MISMATCH', 'transport', 'configure', 'Missing gRPC response.'),
                );
              } else resolve(value);
            }));
        }));
        if (response.length > limits.totalBytes) throw limit();
        return response;
      } catch (error) {
        op.fail(error);
        throw normalize(error);
      } finally {
        op.cleanup();
      }
    },
    stream(args: Args<LightStreamMethod>): AsyncIterableIterator<Uint8Array> {
      const owned = admit(args, streamMethods);
      let op: ReturnType<typeof operation> | undefined,
        finished = false,
        busy = false,
        // Streams time each wait for the server, not the consumer's time between pulls;
        // the mempool stream, silent until the next block by design, only until it opens.
        watched = true;
      async function* run() {
        op = operation(owned.signal, owned.method === 'GetMempoolStream');
        try {
          const { client, metadata, lost } = await op.start();
          const call = client.makeServerStreamRequest(
            service + owned.method,
            Buffer.from,
            bytes => new Uint8Array(bytes),
            owned.request,
            metadata,
            {},
          );
          op.own(call);
          if (owned.method === 'GetMempoolStream') {
            call.once('metadata', () => {
              watched = false;
              op?.disarm();
            });
          }
          call.on('error', () => { }); // Cancellation remains handled even between pulls.
          const terminal = new Promise<void>((resolve, reject) => call.once('status', (value) => {
            if (value.code === status.OK) resolve();
            else reject(normalize(lost(value), true));
          }));
          void terminal.catch(() => { });
          const iterator = call[Symbol.asyncIterator]();
          let total = 0,
            count = 0;
          for (; ;) {
            const item = await op.bounded(iterator.next().catch((error) => {
              throw normalize(lost(error), true);
            }));
            if (item.done) break;
            total += item.value.length;
            if (total > limits.totalBytes || ++count > limits.messages) throw limit();
            op.disarm();
            yield item.value as Uint8Array;
          }
          await op.bounded(terminal);
        } catch (error) {
          op.fail(error);
          throw normalize(error);
        } finally {
          op.cleanup();
        }
      }
      const iterator = run();
      const stream: AsyncIterableIterator<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          if (finished) return { done: true, value: undefined };
          if (busy) throw invalidArgument();
          busy = true;
          try {
            if (watched) op?.arm();
            op?.check();
            const result = await iterator.next();
            if (result.done) finished = true;
            return result;
          } catch (error) {
            finished = true;
            op?.cleanup();
            throw normalize(error);
          } finally {
            busy = false;
          }
        },
        async return() {
          finished = true;
          op?.cancel();
          void iterator.return(undefined).catch(() => { });
          return { done: true, value: undefined };
        },
      };
      // A caller that drops a stream without finishing it never pulls again, and no timer
      // runs between pulls (#115): cancel its call when the iterator is collected.
      abandoned?.register(stream, () => {
        if (!finished) op?.cancel();
      });
      return stream;
    },
  });
}
