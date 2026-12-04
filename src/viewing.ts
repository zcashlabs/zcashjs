import type {
  AccountDescriptor,
  AddressApi,
  AddressRecord,
  ErrorCode,
  Network,
  NonEmpty,
  Op,
  Pool,
  ViewKeyHandle,
  ViewingApi,
} from './types.js';
import type { ViewingAuthority } from './runtime/primitive-capsule.mjs';
import { networkBinding } from './network.js';
import { snapshot, ownBytes } from './clients/owned-plumbing.js';
import { operation } from './clients/light-chain-reads.js';
import { diversifierIndex } from './primitives.js';
import { failure, invalidArgument, isZcashError, errorTag } from './errors.js';

const handles = new WeakMap<ViewKeyHandle, { native: ViewingAuthority; network: Network; closed: boolean }>();
const diagnostics: Record<string, readonly [ErrorCode, string]> = {
  CLOSED: ['CLOSED', 'Viewing authority is disposed.'],
  INVALID_ARGUMENT: ['INVALID_ARGUMENT', 'Invalid viewing input; check the key, format, index and request options.'],
  INVALID_ADDRESS: ['INVALID_ARGUMENT', 'Address is malformed, unsupported or encoded for a different network.'],
  MISSING_AUTHORITY: ['RECEIVER_UNAVAILABLE', 'The viewing key or address lacks a required receiver component.'],
  NETWORK_MISMATCH: [
    'NETWORK_MISMATCH', 'Check the viewing key network and the consensus context network, height and branch.',
  ],
  FULL_VIEWING_KEY_REQUIRED: [
    'FULL_VIEWING_KEY_REQUIRED', 'Exporting a full viewing key requires full viewing authority.',
  ],
  UNSUPPORTED_POOL: [
    'UNSUPPORTED_POOL', 'Requested pool is disabled or unavailable under the configured consensus rules.',
  ],
  INVALID_DIVERSIFIER: [
    'INVALID_DIVERSIFIER', 'No Sapling address exists at this diversifier index; use addresses.find to search.',
  ],
  DIVERSIFIER_EXHAUSTED: ['DIVERSIFIER_EXHAUSTED', 'Diversifier index range is exhausted.'],
  ADDRESS_SEARCH_LIMIT: ['ADDRESS_SEARCH_LIMIT', 'No valid address found within maxAttempts; adjust the search range.'],
  DISCOVERY_RANGE_UNSAFE: ['DISCOVERY_RANGE_UNSAFE', 'Transparent address index exceeds the safe discovery range.'],
  RECEIVER_UNAVAILABLE: [
    'RECEIVER_UNAVAILABLE', 'A receiver could not be derived or selected with this viewing authority.',
  ],
  RESOURCE_LIMIT: [
    'RESOURCE_LIMIT', 'Viewing operation exceeds a resource limit; reduce input size or search attempts.',
  ],
};
function mapped(error: unknown): never {
  if (isZcashError(error)) throw error;
  const name = errorTag(error);
  const diagnostic = typeof name === 'string' && Object.hasOwn(diagnostics, name) ? diagnostics[name] : undefined;
  const code = diagnostic?.[0];
  throw failure(
    code ?? 'RUNTIME_UNAVAILABLE',
    code ? 'address' : 'runtime',
    code === 'CLOSED' ? 'none' : code === 'RESOURCE_LIMIT' || !code ? 'configure' : 'correct-input',
    diagnostic?.[1] ?? 'Viewing runtime failed.',
  );
}
function run<T>(signal: AbortSignal | undefined, action: () => T): T {
  let pending: ReturnType<typeof operation>;
  try {
    pending = operation(signal);
  } catch {
    throw invalidArgument();
  }
  try {
    pending.check();
    const value = action();
    pending.check();
    return value;
  } catch (error) {
    return mapped(error);
  } finally {
    pending.close();
  }
}
function authority(account: unknown) {
  const value = snapshot(account, ['network', 'viewing', 'components', 'enabledPools', 'provenance']);
  if (typeof value.viewing !== 'object' || value.viewing === null) throw invalidArgument();
  const handle = handles.get(value.viewing as ViewKeyHandle);
  if (!handle || value.network !== handle.network) throw invalidArgument();
  if (handle.closed) throw failure('CLOSED', 'account', 'none', 'Viewing authority is disposed.');
  return { ...handle, viewing: value.viewing as ViewKeyHandle };
}
/** Preserve the genuine handle while projecting metadata from its native authority. */
export function checkedAccountDescriptor(account: unknown): AccountDescriptor {
  const owned = snapshot(account, ['network', 'viewing', 'components', 'enabledPools', 'provenance']);
  const state = authority(owned),
    data = state.native.describe();
  return Object.freeze({
    network: state.network,
    viewing: state.viewing,
    components: Object.freeze([...data.components]),
    enabledPools: Object.freeze([...data.enabledPools]),
    provenance: data.provenance,
  });
}
function descriptor(native: ViewingAuthority, network: Network): AccountDescriptor {
  try {
    const data = native.describe();
    const state = { native, network, closed: false };
    const viewing = Object.freeze({
      kind: data.kind,
      async dispose() {
        if (!state.closed) {
          state.closed = true;
          try {
            native.dispose();
          } catch (error) {
            mapped(error);
          }
        }
      },
    }) as ViewKeyHandle;
    handles.set(viewing, state);
    return Object.freeze({
      network,
      viewing,
      components: Object.freeze([...data.components]),
      enabledPools: Object.freeze([...data.enabledPools]),
      provenance: data.provenance,
    });
  } catch (error) {
    native.dispose();
    return mapped(error);
  }
}
function request(value: unknown): string {
  if (value === undefined) return '{"format":"unified"}';
  const owned = snapshot(value as object, ['format', 'transparent', 'sapling', 'ironwood']);
  const shape = owned as Record<string, unknown>,
    keys = Object.keys(shape);
  if (shape.format === 'transparent') {
    if (keys.length !== 1) throw invalidArgument();
  } else if (shape.format !== 'unified') throw invalidArgument();
  // Naming any receiver means naming all three: an omitted one has no default (#356).
  else if (keys.length !== 1 && ['transparent', 'sapling', 'ironwood'].some(name => !keys.includes(name))) {
    throw invalidArgument('ADDRESS_REQUEST_INCOMPLETE');
  } else if (keys.length !== 1
    && (keys.length !== 4
      || !['require', 'omit', 'allow'].includes(shape.transparent as string)
      || !['require', 'omit'].includes(shape.sapling as string)
      || !['require', 'omit'].includes(shape.ironwood as string)
      || shape.sapling !== 'require' && shape.ironwood !== 'require')) throw invalidArgument();
  return JSON.stringify(owned);
}
function record(value: ReturnType<ViewingAuthority['derive']>): AddressRecord {
  return {
    address: value.address,
    index: diversifierIndex(BigInt(value.index)),
    receiverTypes: [...value.receiverTypes],
    intendedPools: [...value.intendedPools],
  };
}

/** Caller-owned native viewing authority, independent of wallet storage. */
export async function accountFromViewingKey(
  args: { network: Network; format: 'ufvk' | 'uivk'; encoded: string; enabledPools: NonEmpty<Pool> } & Op,
): Promise<AccountDescriptor> {
  const owned = snapshot(args, ['network', 'format', 'encoded', 'enabledPools', 'signal']);
  const bound = networkBinding(owned.network);
  if (!Array.isArray(owned.enabledPools) || !owned.enabledPools.length
    || owned.enabledPools.length > 3) throw invalidArgument();
  const pools: Pool[] = [];
  for (let i = 0; i < owned.enabledPools.length; i++) {
    const field = Object.getOwnPropertyDescriptor(owned.enabledPools, String(i));
    if (!field || !Object.hasOwn(field, 'value')
      || !['transparent', 'sapling', 'ironwood'].includes(field.value)) throw invalidArgument();
    pools.push(field.value);
  }
  let native: ViewingAuthority | undefined;
  try {
    run(owned.signal, () => {
      native = bound.codec.openViewingAuthority(
        bound.definition.parameters.bytes,
        owned.format,
        owned.encoded,
        JSON.stringify(pools),
      );
    });
    return descriptor(native!, owned.network);
  } catch (error) {
    native?.dispose();
    return mapped(error);
  }
}
export const viewing = Object.freeze<ViewingApi>({
  async export(args) {
    const owned = snapshot(args, ['account', 'format', 'acknowledge', 'signal']);
    const handle = authority(owned.account);
    return run(owned.signal, () => handle.native.export(owned.format, owned.acknowledge));
  },
  async toIncoming(args) {
    const owned = snapshot(args, ['account', 'signal']),
      handle = authority(owned.account);
    let native: ViewingAuthority | undefined;
    try {
      run(owned.signal, () => {
        native = handle.native.toIncoming();
      });
      return descriptor(native!, handle.network);
    } catch (error) {
      native?.dispose();
      return mapped(error);
    }
  },
});
export const addresses = Object.freeze<AddressApi>({
  async derive(args) {
    const owned = snapshot(args, ['account', 'index', 'request', 'signal']),
      handle = authority(owned.account);
    const index = diversifierIndex(owned.index).toString(),
      shape = request(owned.request);
    return run(owned.signal, () => record(handle.native.derive(index, shape)));
  },
  async find(args) {
    const owned = snapshot(args, ['account', 'start', 'request', 'maxAttempts', 'signal']),
      handle = authority(owned.account);
    const index = diversifierIndex(owned.start).toString(),
      shape = request(owned.request);
    return run(owned.signal, () => record(handle.native.find(index, shape, owned.maxAttempts)));
  },
  async decode(args) {
    const owned = snapshot(args, ['network', 'address', 'signal']),
      bound = networkBinding(owned.network);
    return run(
      owned.signal,
      () => ({
        network: owned.network,
        ...bound.codec.decodeViewingAddress(bound.definition.parameters.bytes, owned.address),
      }),
    );
  },
  async selectReceiver(args) {
    const owned = snapshot(args, ['address', 'pool', 'context', 'signal']);
    const address = snapshot(owned.address, ['network', 'encoded', 'knownReceivers', 'unknownTypecodes']);
    const context = snapshot(owned.context, ['network', 'targetHeight', 'branchId']);
    const bound = networkBinding(address.network),
      other = networkBinding(context.network);
    if (bound.definition.binding !== other.definition.binding) {
      throw failure(
        'NETWORK_MISMATCH',
        'address',
        'correct-input',
        'Receiver context uses a different network.',
      );
    }
    return run(owned.signal, () => {
      const result = bound.codec.selectViewingReceiver(
        bound.definition.parameters.bytes,
        address.encoded,
        owned.pool,
        context.targetHeight,
        context.branchId,
      );
      return {
        ...result,
        bytes: ownBytes(
          result.bytes,
          invalidArgument,
          () => failure('RESOURCE_LIMIT', 'address', 'configure', 'Receiver exceeds limit.'),
        ),
      };
    });
  },
});
