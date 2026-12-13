import { addressInput, broadcastInput } from './clients/request-inputs.js';
import type {
  CustomLightTransport, GrpcTransport, HeightRange, LightClient, LightClientOptions, Network, NetworkDefinition, Op,
  PublicTransaction,
} from './types.js';
import { validatePqAddress } from './clients/pq-address.js';
import { defineNetwork, networkBinding } from './network.js';
import { grpc, grpcAdapter, grpcBinding } from './grpc.js';
import { failure, invalidArgument, passNativeFault } from './errors.js';
import { signalAborted } from './abort.js';
import { snapshot } from './clients/owned-plumbing.js';
import { ownCustomLightTransport } from './clients/custom-light.js';
import * as chain from './clients/light-chain-reads.js';
import * as transactions from './clients/light-transaction-reads.js';
import * as transparent from './clients/light-transparent-reads.js';
import { matchesLightNetwork, readLightdInfo } from './clients/light-server-observation.js';

// Not AbortSignal.prototype.throwIfAborted: React Native 0.86 and older have none (#343).
function stopIfAborted(signal: AbortSignal) {
  if (signalAborted.call(signal)) throw failure('ABORTED', 'query', 'none', 'Light client request aborted.');
}
const clients = new WeakMap<LightClient, Readonly<{ network: Network; endpoint: string | null }>>();
/** Unknown custom transports have no qualified durable route identity. */
export const lightClientBinding = (client: LightClient) => clients.get(client);
type PqAddressRead = (args: { address: string } & HeightRange & Op) => AsyncIterable<PublicTransaction>;
const pqAddressReads = new WeakMap<LightClient, PqAddressRead>();
/** SDK-created clients only: address-transaction reads for Revision 2 Bonsai receivers. */
export const lightPqAddressReads = (client: LightClient) => pqAddressReads.get(client);

/** Endpoint shorthand initializes network codecs; connection/handshake remain lazy. */
export function createLightClient(endpoint: string, options?: LightClientOptions): Promise<LightClient>;
/** Explicit composition retains its synchronous, lazy construction. */
export function createLightClient(
  args: { network: Network; transport: GrpcTransport | CustomLightTransport },
): LightClient;
export function createLightClient(
  args: string | { network: Network; transport: GrpcTransport | CustomLightTransport },
  options?: LightClientOptions,
): LightClient | Promise<LightClient> {
  if (typeof args === 'string') return lightFromEndpoint(args, options);
  if (options !== undefined) throw invalidArgument();
  const input = snapshot(args, ['network', 'transport']);
  const { network } = input;
  const { definition, codec } = networkBinding(network);
  let selected: CustomLightTransport,
    endpoint: string | null = null;
  try {
    endpoint = new URL(grpcBinding(input.transport as GrpcTransport).url).href;
    selected = grpcAdapter(input.transport as GrpcTransport);
  } catch {
    selected = input.transport as CustomLightTransport;
  }
  const transport = ownCustomLightTransport(selected);
  const family = definition.parameters.encoding;
  let native: Promise<{
    wire: ReturnType<typeof import('./runtime/lightwire-capsule.mjs')['initialize']>;
    address: ReturnType<typeof import('./runtime/transparent-address-capsule.mjs')['initialize']>;
  }> | undefined;
  let verified = false;
  async function ready(signal: AbortSignal) {
    native ??= Promise.all(
      [import('./runtime/lightwire-capsule.mjs'), import('./runtime/transparent-address-capsule.mjs')],
    )
      .then(([wire, address]) => ({ wire: wire.initialize(), address: address.initialize() }));
    let value: Awaited<NonNullable<typeof native>>;
    try {
      value = await native;
    } catch {
      throw failure('RUNTIME_UNAVAILABLE', 'runtime', 'configure', 'Light codecs unavailable.');
    }
    stopIfAborted(signal);
    if (!verified) {
      const info = await readLightdInfo({ codec: value.wire, transport, sourceId: transport.sourceId }, { signal });
      const branch = codec.consensusContext(
        definition.parametersFormat,
        definition.parameters.bytes,
        info.blockHeight,
      ).branchId;
      const mismatch = !matchesLightNetwork(info.chainName, family)
        ? 'Light server chain name does not match the configured network encoding.'
        : info.saplingActivationHeight !== definition.parameters.heights[1]
          ? 'Light server Sapling activation height does not match the configured network.'
          : info.branchId !== branch.toString(16).padStart(8, '0')
            ? 'Light server consensus branch ID does not match the configured network at the reported block height.'
            : undefined;
      if (mismatch) {
        throw failure(
          'NETWORK_MISMATCH',
          'query',
          'configure',
          mismatch,
        );
      }
      // lightwalletd requires a Sapling tree for GetTreeState, which genesis lacks.
      // Block 1 links directly to genesis; consume the bounded stream completely.
      for await (const block of chain.streamCompactBlocks(
        value.wire,
        transport,
        { fromHeight: 1, toHeight: 1, signal },
      )) {
        if (block.previousHash !== network.genesisHash) {
          throw failure(
            'NETWORK_MISMATCH',
            'query',
            'configure',
            'Light server genesis mismatch.',
          );
        }
      }
      stopIfAborted(signal);
      verified = true;
    }
    return value;
  }
  type Native = Awaited<ReturnType<typeof ready>>;
  function source(value: Native): transactions.LightTransactionSource {
    return {
      wire: value.wire,
      transport,
      validateAddress(address) {
        try {
          return value.address.decode(address, family).canonical;
        } catch (error) {
          passNativeFault(error); // A faulty native module is not a bad address (#343).
          throw invalidArgument();
        }
      },
      async decodeTransaction(raw, height) {
        // No mined height is available for mempool/off-chain/submission. Let Rust check the
        // embedded branch against each distinct registered context, including future upgrades.
        const heights = height === null ? [0, ...definition.parameters.heights.filter(h => h !== null)] : [height];
        const branches = new Set(
          heights.map(
            at => codec.consensusContext(definition.parametersFormat, definition.parameters.bytes, at).branchId,
          ),
        );
        for (const branch of branches) {
          try {
            return codec.decodeTransaction(raw, branch);
          } catch { /* Try the next registered native context. */ }
        }
        throw invalidArgument();
      },
    };
  }
  async function unary<A extends Op, T>(
    args: A,
    keys: readonly string[],
    call: (value: Native, args: A) => Promise<T>,
    broadcast = false,
  ): Promise<T> {
    const owned = snapshot(args, [...keys, 'signal']);
    chain.admit(transport, owned, [...keys, 'signal']);
    const pending = chain.operation(owned.signal);
    try {
      pending.check();
      const value = await pending.wait(ready(pending.signal));
      pending.check();
      // Submission owns the dispatch boundary: cancellation after dispatch is an unknown report.
      if (broadcast) return await call(value, { ...owned, signal: pending.signal });
      const result = await pending.wait(call(value, { ...owned, signal: pending.signal }));
      pending.check();
      return result;
    } finally {
      pending.close();
    }
  }
  function stream<A extends Op, T>(
    args: A,
    keys: readonly string[],
    call: (value: Native, args: A) => AsyncIterable<T>,
  ): AsyncIterableIterator<T> {
    const owned = snapshot(args, [...keys, 'signal']);
    chain.admit(transport, owned, [...keys, 'signal']);
    let iterator: AsyncIterator<T> | undefined,
      finished = false,
      busy = false;
    let pending: ReturnType<typeof chain.operation> | undefined;
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      async next() {
        if (finished) return { done: true, value: undefined };
        if (busy) throw invalidArgument();
        busy = true;
        try {
          pending ??= chain.operation(owned.signal, () => {
            void iterator?.return?.().catch(() => { });
          });
          pending.check();
          if (!iterator) {
            const value = await pending.wait(ready(pending.signal));
            pending.check();
            iterator = call(value, { ...owned, signal: pending.signal })[Symbol.asyncIterator]();
          }
          const result = await pending.wait(iterator.next());
          pending.check();
          if (result.done) {
            finished = true;
            pending.close();
          }
          return result;
        } catch (error) {
          finished = true;
          pending?.close();
          throw error;
        } finally {
          busy = false;
        }
      },
      async return() {
        finished = true;
        pending?.cancel();
        return { done: true, value: undefined };
      },
    };
  }
  const client = Object.freeze({
    network,
    getTip: (args = {}) => unary(args, [], (v, a) => chain.getTip(v.wire, transport, a)),
    getServerInfo: (args = {}) => unary(args, [], async (v, a) => {
      const info = await readLightdInfo({ codec: v.wire, transport, sourceId: transport.sourceId }, a);
      return {
        networkIdentity: network.identity,
        vendor: info.vendor,
        version: info.version,
        protocolRevision: info.protocolRevision,
        chainName: info.chainName,
        pqTransparentSupport: info.pqTransparentSupport,
        sourceId: info.sourceId,
        observedAt: info.observedAt,
      };
    }),
    getTreeState: args => unary(
      args,
      ['height', 'hash'],
      (v, a) => chain.getTreeState(v.wire, transport, network, family, a),
    ),
    getAddressUtxos: async args => unary(
      addressInput(args),
      ['addresses'],
      (v, a) => transparent.getAddressUtxos(v.address, v.wire, transport, family, a),
    ),
    getAddressBalance: async args => unary(
      addressInput(args),
      ['addresses'],
      (v, a) => transparent.getAddressBalance(v.address, v.wire, transport, family, a),
    ),
    streamCompactBlocks: args => stream(
      args,
      ['fromHeight', 'toHeight'],
      (v, a) => chain.streamCompactBlocks(v.wire, transport, a),
    ),
    getTransaction: args => unary(args, ['txid'], (v, a) => transactions.getTransaction(source(v), a)),
    getSubtreeRoots: args => stream(
      args,
      ['pool', 'startIndex', 'limit'],
      (v, a) => transactions.getSubtreeRoots(source(v), a),
    ),
    streamAddressTransactions: args => stream(
      args,
      ['address', 'fromHeight', 'toHeight'],
      (v, a) => transactions.streamAddressTransactions(source(v), a),
    ),
    streamMempool: (args = {}) => stream(args, [], (v, a) => transactions.streamMempool(source(v), a)),
    broadcastTransaction: async args => unary(
      broadcastInput(args),
      ['bytes'],
      (v, a) => transactions.broadcastTransaction(source(v), a),
      true,
    ),
  } satisfies LightClient);
  clients.set(client, Object.freeze({ network, endpoint }));
  // The wallet's Bonsai discovery reads Revision 2 PQ receivers that the public
  // `streamAddressTransactions` codec refuses; only native-issued addresses come here (#453).
  pqAddressReads.set(client, args => stream(
    args,
    ['address', 'fromHeight', 'toHeight'],
    (v, a) => transactions.streamAddressTransactions(
      { ...source(v), validateAddress: address => validatePqAddress(address, family) }, a),
  ));
  return client;
}

async function lightFromEndpoint(endpoint: string, options: LightClientOptions = {}): Promise<LightClient> {
  const input = snapshot(options, ['network', 'transportOptions']);
  const overrides = input.transportOptions === undefined
    ? {}
    : snapshot(input.transportOptions,
        ['sourceId', 'timeoutMs', 'readRetry', 'maxResponseBytes', 'headers', 'fetch']);
  // grpc owns/validates nested options before the first asynchronous boundary.
  const transport = grpc(endpoint, {
    sourceId: 'lightwallet',
    timeoutMs: 30000,
    readRetry: { attempts: 2, delayMs: 500 },
    maxResponseBytes: 4 * 1024 * 1024,
    ...overrides,
  });
  let network: Network;
  if (input.network === undefined || typeof input.network === 'string') {
    network = await defineNetwork(input.network);
  } else {
    try {
      networkBinding(input.network);
      network = input.network as Network;
    } catch {
      network = await defineNetwork(input.network as NetworkDefinition);
    }
  }
  return createLightClient({ network, transport });
}
