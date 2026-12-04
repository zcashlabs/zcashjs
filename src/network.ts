import type { BuiltinNetwork, ConsensusContext, Network, NetworkDefinition, Op } from './types.js';
import { networkPreset } from './network-presets.js';
import { bindNetworkDefinition } from './network-parameters.js';
import { ownBytes, snapshot } from './clients/owned-plumbing.js';
import { failure, invalidArgument, isZcashError, passNativeFault } from './errors.js';
import { refuseSignalProxy } from './abort.js';

type Codec = typeof import('./runtime/primitive-capsule.mjs');
const networks = new WeakMap<
  Network,
  Readonly<{ definition: ReturnType<typeof bindNetworkDefinition>; codec: Codec }>
>();
let codec: Promise<Codec> | undefined;
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const cancelled = () => failure('ABORTED', 'validation', 'none', 'Network definition aborted.');
const limit = () => failure('RESOURCE_LIMIT', 'validation', 'correct-input', 'Network definition exceeds limit.');

/** Package-owned handle-free codecs: lazy native initialization, no worker or fetch. */
export async function defineNetwork(args: BuiltinNetwork | (NetworkDefinition & Op) = 'mainnet'): Promise<Network> {
  if (typeof args === 'string') args = networkPreset(args);
  let input: Record<string, unknown>;
  try {
    if (!args || typeof args !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) throw 0;
    input = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(args)) {
      if (typeof key !== 'string'
        || !['identity', 'genesisHash', 'parameters', 'parametersFormat', 'signal'].includes(key)) throw 0;
      const field = Object.getOwnPropertyDescriptor(args, key);
      if (!field || !Object.hasOwn(field, 'value')) throw 0;
      input[key] = field.value;
    }
  } catch {
    throw invalidArgument();
  }
  if (typeof input.identity !== 'string') throw invalidArgument();
  if (input.identity.length > 1024) throw limit();
  const parameters = ownBytes(input.parameters as Uint8Array, invalidArgument, limit);
  if (parameters.length > 256) throw limit();
  const definition = bindNetworkDefinition({
    identity: input.identity,
    genesisHash: input.genesisHash as NetworkDefinition['genesisHash'],
    parametersFormat: input.parametersFormat as string,
    parameters,
  });
  const signal = input.signal;
  if (signal !== undefined) {
    try {
      // The shared proxy check, which also holds where `process` lacks Node's APIs (#124).
      refuseSignalProxy(signal);
      if (aborted.call(signal)) throw cancelled();
    } catch (error) {
      throw isZcashError(error) ? error : invalidArgument();
    }
  }
  let native: Codec;
  try {
    codec ??= import('./runtime/primitive-capsule.mjs');
    native = await codec;
  } catch {
    throw failure('RUNTIME_UNAVAILABLE', 'runtime', 'configure', 'Network codecs unavailable.');
  }
  // Cancellation is observed before and after the module-load boundary; synchronous pure native work
  // has no independently running job or handle to abandon.
  if (signal !== undefined && aborted.call(signal)) throw cancelled();
  try {
    native.initialize();
  } catch {
    throw failure('RUNTIME_UNAVAILABLE', 'runtime', 'configure', 'Network codecs unavailable.');
  }
  try {
    native.consensusContext(definition.parametersFormat, parameters, 0);
  } catch (error) {
    // A preset's parameters are the SDK's own: only the native verdict on them is the
    // caller's INVALID_ARGUMENT, not a faulty or mismatched native module (#343).
    passNativeFault(error);
    throw invalidArgument();
  }
  const network = Object.freeze({ identity: definition.identity, genesisHash: definition.genesisHash }) as Network;
  networks.set(network, Object.freeze({ definition, codec: native }));
  return network;
}

/** Derive consensus rules for an explicit height using the registered network schedule. */
export function getConsensusContext(args: { network: Network; targetHeight: number }): ConsensusContext {
  const { network, targetHeight } = snapshot(args, ['network', 'targetHeight']);
  const { definition, codec: native } = networkBinding(network);
  if (!Number.isInteger(targetHeight) || targetHeight < 0 || targetHeight > 0xffffffff) throw invalidArgument();
  try {
    const { branchId } = native.consensusContext(
      definition.parametersFormat, definition.parameters.bytes, targetHeight,
    );
    return Object.freeze({ network, targetHeight, branchId });
  } catch {
    throw failure('RUNTIME_UNAVAILABLE', 'runtime', 'configure', 'Consensus context derivation failed.');
  }
}

/** Internal instance admission; structurally similar user objects are not Networks. */
export function networkBinding(network: unknown) {
  const bound = typeof network === 'object' && network !== null ? networks.get(network as Network) : undefined;
  if (!bound) throw invalidArgument();
  return bound;
}
