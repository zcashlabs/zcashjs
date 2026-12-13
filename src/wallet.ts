import { admitSignal, OwnAbortController } from './abort.js';
import { addressInput, broadcastInput } from './clients/request-inputs.js';
import { confirmationsPolicy, observationOptions, pirOptions, recoveryPolicy } from './options.js';
import { runEnhancePass, runPirTask, runReceiverRound } from './wallet/pir.js';
import type { PrivateEnhance } from './wallet/sync.js';
import { provingOptions } from './wallet/proving-assets.js';
import { packageProving } from './runtime/package-proving.js';
import type {
  WalletClient,
  WalletOptions,
  WalletEndpointOptions,
  ZcashClient,
  LightClient,
  PublicClient,
  Network,
  Op,
  SyncStatus,
  PrivateStatus,
  WalletAddressesApi,
  BonsaiSyncArgs,
  BonsaiReadArgs,
  BonsaiSyncResult,
  BonsaiReceiveState,
  BonsaiProposeArgs,
  BonsaiSignArgs,
  BonsaiPaymentArgs,
  BonsaiImportArgs,
} from './types.js';
import { clearStorageKey, openWalletRuntime, runtimeOptions, walletStorage } from './runtime/wallet.js';
import type { WalletStorage } from './types.js';
import { nativeTransport, reactNative } from './runtime/platform.js';
import { networkBinding } from './network.js';
import { createLightClient, lightClientBinding, lightPqAddressReads } from './light.js';
import { lightBonsaiSource, readBonsaiReceive, syncBonsaiReceive } from './wallet/bonsai-receive.js';
import type { PqHistoryCall } from './wallet/bonsai-receive.js';
import { bonsaiSend } from './wallet/bonsai-send.js';
import { publicClientBinding } from './public.js';
import { composedOperation, operation } from './clients/light-chain-reads.js';
import { snapshot, dataField } from './clients/owned-plumbing.js';
import { failure, invalidArgument, isZcashError } from './errors.js';
import { walletAccounts } from './wallet/accounts.js';
import { WalletSync } from './wallet/sync.js';
import { WalletProposals } from './wallet/proposals.js';
import { WalletPayments } from './wallet/payments.js';
import { walletPropose, policyCopy } from './wallet/propose-intent.js';
import { walletSign } from './wallet/sign.js';
import { walletExecute } from './wallet/execute.js';

const closed = () => failure('CLOSED', 'runtime', 'none', 'Wallet is closed.');
const startupAborted = () => failure('ABORTED', 'runtime', 'none', 'Wallet startup aborted.');
/** How long close() waits for the wallet's runtime before stopping it as crashed (#381). */
const closeDeadlineMs = 30000;

/**
 * `closing`, settled within closeDeadlineMs. Past it, a native call or worker that stopped
 * answering would hold close forever (#381): the runtime is stopped as crashed, which fails
 * every call still waiting on it and releases its owner, so a new wallet starts a fresh one;
 * close rejects with TIMEOUT.
 */
function closeWithin(closing: Promise<void>, session: { crashed(): void }): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      session.crashed();
      reject(failure('TIMEOUT', 'runtime', 'reopen', 'Wallet close timed out; its runtime was stopped.'));
    }, closeDeadlineMs);
    closing.then(() => {
      clearTimeout(timer);
      resolve();
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
const noPolicy = () => failure('INVALID_ARGUMENT', 'proposal', 'configure', 'A transaction policy is required.');
function callInput<T extends Op>(args: T): T {
  try {
    const keys = Object.getOwnPropertyNames(args);
    if (keys.length > 32) throw invalidArgument();
    return snapshot(args, keys);
  } catch (error) {
    throw isZcashError(error) ? error : invalidArgument();
  }
}
function matching(client: { readonly network: Network }, network: Network) {
  const candidate = dataField(client, 'network') as Network;
  if (networkBinding(candidate).definition.binding !== networkBinding(network).definition.binding) {
    throw failure(
      'NETWORK_MISMATCH',
      'validation',
      'configure',
      'Client network differs from wallet network.',
    );
  }
}
const lightMethods = [
  'getTip',
  'getServerInfo',
  'getTransaction',
  'getAddressUtxos',
  'getAddressBalance',
  'getTreeState',
  'getSubtreeRoots',
  'streamCompactBlocks',
  'streamAddressTransactions',
  'streamMempool',
  'broadcastTransaction',
];
const publicMethods = [
  'getTip',
  'getBlock',
  'getBlockHeader',
  'getTransaction',
  'getTransactionStatus',
  'getUtxos',
  'getTreeState',
  'getSubtreeRoots',
  'broadcastTransaction',
  'waitForTransaction',
  'watchTransaction',
];
function capture<T extends LightClient | PublicClient>(client: T, network: Network, light: boolean): T {
  matching(client, network);
  // Genuine factories already freeze methods and retain their private route identity.
  if (lightClientBinding(client as LightClient) || publicClientBinding(client as PublicClient)) return client;
  const copy: Record<string, unknown> = { network: dataField(client, 'network') };
  for (const name of light ? lightMethods : publicMethods) {
    const method = dataField(client, name);
    if (typeof method !== 'function') throw invalidArgument();
    const stream = name.startsWith('stream') || name === 'getSubtreeRoots' || name === 'watchTransaction';
    copy[name] = (args: Op = {}) => {
      const input = name === 'broadcastTransaction'
        ? broadcastInput(args)
        : ['getAddressUtxos', 'getAddressBalance', 'getUtxos'].includes(name)
            ? addressInput(args)
            : callInput(args);
      if (!stream) {
        return (async () => {
          const pending = operation(input.signal);
          try {
            pending.check();
            return await pending.wait(Reflect.apply(method, client, [{ ...input, signal: pending.signal }]));
          } finally {
            pending.close();
          }
        })();
      }
      let pending: ReturnType<typeof operation> | undefined,
        iterator: AsyncIterator<unknown> | undefined,
        done = false;
      const finish = () => {
        done = true;
        pending?.close();
        try {
          void Promise.resolve(iterator?.return?.()).catch(() => { });
        } catch { /* Caller-owned iterator cleanup cannot retain wallet lifetime. */ }
      };
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          if (done) return { done: true, value: undefined };
          try {
            if (!pending) {
              pending = operation(input.signal);
              pending.check();
              iterator = Reflect.apply(method, client, [{ ...input, signal: pending.signal }])[Symbol.asyncIterator]();
            }
            const result = await pending.wait(iterator!.next());
            if (result.done) finish();
            return result;
          } catch (error) {
            finish();
            throw error;
          }
        },
        async return() {
          finish();
          return { done: true, value: undefined };
        },
      };
    };
  }
  return Object.freeze(copy) as unknown as T;
}
/** React Native bundles no proving parameters, so the package default could never prove:
 * a wallet there must name its parameter files with `nativeProving` (#330). A missing
 * native package still reports RUNTIME_UNAVAILABLE first (#302). */
function requireNativeProving(proving: unknown): void {
  if (!reactNative || proving !== undefined) return;
  nativeTransport();
  throw failure('INVALID_ARGUMENT', 'validation', 'correct-input',
    'React Native wallets need proving: nativeProving({ directory }), with the parameter files '
    + 'from downloadProvingParameters.', false, undefined, undefined, undefined, 'PROVING_REQUIRED');
}

/** Own the configured components and their lifetime; native code owns wallet state. */
export function createWalletClient(endpoint: string, options: WalletEndpointOptions): Promise<WalletClient>;
export function createWalletClient(args: WalletOptions): Promise<WalletClient>;
export async function createWalletClient(
  args: WalletOptions | string, options?: WalletEndpointOptions,
): Promise<WalletClient> {
  if (typeof args === 'string') return walletFromEndpoint(args, options);
  if (options !== undefined) throw invalidArgument();
  const input = snapshot(
    args,
    [
      'network',
      'storage',
      'runtime',
      'confirmations',
      'light',
      'broadcaster',
      'transactionPolicy',
      'proving',
      'observation',
      'recovery',
      'pir',
      'signal',
    ],
  );
  // An abort while opening is the wallet's startup, not a light-chain read (#381).
  const pending = operation(input.signal, undefined, startupAborted);
  let ownedStorage: WalletStorage | undefined;
  let wallet: Awaited<ReturnType<typeof openWalletRuntime>> | undefined;
  let accounts: ReturnType<typeof walletAccounts> | undefined,
    sync: WalletSync | undefined,
    payments: WalletPayments | undefined;
  try {
    pending.check();
    requireNativeProving(input.proving);
    const bound = networkBinding(input.network);
    const runtime = runtimeOptions(input.runtime);
    const storage = walletStorage(input.storage, reactNative || runtime.engine !== undefined);
    ownedStorage = storage;
    const confirmations = confirmationsPolicy(input.confirmations);
    const policy = input.transactionPolicy === undefined ? undefined : policyCopy(input.transactionPolicy);
    if (policy
      && Object.keys(confirmations).some(
        key => confirmations[key as keyof typeof confirmations]
          !== policy.confirmations[key as keyof typeof confirmations],
      )) throw invalidArgument();
    const observation = observationOptions(input.observation);
    const pir = pirOptions(input.pir);
    // How every PIR request is performed and bounded.
    const pirRun = {
      ...(pir.fetch ? { fetch: pir.fetch } : {}), ...(pir.timeoutMs ? { timeoutMs: pir.timeoutMs } : {}),
    };
    if (pir.enhance && !(reactNative || runtime.engine !== undefined)) {
      throw failure('RUNTIME_UNAVAILABLE', 'runtime', 'configure',
        'Private enhancement needs a native or WASI engine (runtime.engine).');
    }
    const recovery = recoveryPolicy(input.recovery, Boolean(input.light), Boolean(input.broadcaster));
    const light = input.light === undefined ? undefined : capture(input.light, input.network, true);
    const broadcaster = input.broadcaster === undefined
      ? undefined
      : input.broadcaster === input.light
        ? light
        : capture(
            input.broadcaster,
            input.network,
            dataField(input.broadcaster, 'getTransactionStatus') === undefined,
          );
    const proving = provingOptions(input.proving === undefined ? packageProving() : input.proving);
    const options = {
      network: input.network,
      runtime,
      storage,
      confirmations,
      observation,
      recovery,
      ...(light ? { light } : {}),
      ...(broadcaster ? { broadcaster } : {}),
    };
    wallet = await openWalletRuntime({
      runtime,
      storage,
      network: {
        identity: bound.definition.identity,
        genesisHash: bound.definition.genesisHash,
        parametersFormat: bound.definition.parametersFormat,
        parameters: bound.definition.parameters.bytes,
      },
      signal: pending.signal,
    });
    pending.check();
    accounts = walletAccounts(wallet, input.network);
    let privateEnhance: PrivateEnhance | undefined;
    if (pir.enhance) {
      // Protected transactions now go to PIR only (#88).
      await wallet.session.pir.enhanceMode({ private: true });
      const origin = pir.enhance.origin,
        session = wallet.session;
      privateEnhance = signal => runEnhancePass(session, origin, {
        ...pirRun, ...(signal ? { signal } : {}),
      });
    }
    sync = new WalletSync(wallet.session, light, observation, runtime.scanBatchSize, privateEnhance);
    const proposals = new WalletProposals(wallet.session, input.network, proving, input.proving === undefined);
    const submissionSync = sync;
    payments = new WalletPayments(wallet, proposals, options,
      light ? signal => submissionSync.refreshForSubmission(signal) : undefined);
    const report = await payments.recover({ signal: pending.signal });
    pending.check();
    const runtimeOwner = wallet,
      accountOwner = accounts,
      syncOwner = sync,
      paymentOwner = payments;
    const stopped = new OwnAbortController(),
      active = new Set<Promise<unknown>>();
    let closing: Promise<void> | undefined;
    const check = () => {
      if (stopped.signal.aborted) throw closed();
      runtimeOwner.session.check();
    };
    const callAborted = () => failure('ABORTED', 'runtime', 'none', 'Wallet operation aborted.');
    // Every method returns a promise that rejects, never throwing synchronously (#303).
    function call<A extends Op, R>(method: (args: A) => Promise<R>, defaults = false): (args: A) => Promise<R> {
      return (args) => {
        let work: ReturnType<typeof operation> | undefined;
        let result: Promise<R>;
        try {
          check();
          const original = defaults && args === undefined ? {} : args;
          const owned = callInput(original as A);
          admitSignal(owned.signal);
          work = composedOperation(owned.signal ? [owned.signal, stopped.signal] : [stopped.signal], callAborted);
          work.check();
          if (active.size >= runtime.maxQueuedJobs) {
            throw failure(
              'RESOURCE_LIMIT',
              'runtime',
              'configure',
              'Wallet work queue is full.',
            );
          }
          result = Promise.resolve(method({ ...owned, signal: work.signal }));
        } catch (error) {
          work?.close();
          return Promise.reject(error);
        }
        const settled = work;
        active.add(result);
        void result.finally(() => {
          active.delete(result);
          settled.close();
        }).catch(() => { });
        return result;
      };
    }
    const propose: WalletClient['propose'] = policy
      ? walletPropose(proposals, syncOwner, policy)
      : async () => {
        throw noPolicy();
      };
    const execute = walletExecute(runtimeOwner, accountOwner, proposals, paymentOwner, propose);
    // Submission goes over the configured broadcaster, else the light client, as payments do.
    // Bonsai spends use the wallet's configured confirmations, as getBalance and propose do (#453).
    const bonsaiSession = {
      ...runtimeOwner.session.bonsai,
      propose: (args: { accountId: string; to: string; amount: string } & Op) =>
        runtimeOwner.session.bonsai.propose({ ...args, confirmations }),
    };
    const bonsaiSends = () => bonsaiSend(bonsaiSession, light, broadcaster ?? light);
    const api: WalletClient = {
      network: input.network,
      recovery: report,
      accounts: Object.freeze({
        ...accountOwner.api,
        create: call(accountOwner.api.create),
        import: call(accountOwner.api.import) as typeof accountOwner.api.import,
        list: call(accountOwner.api.list, true),
        get: call(accountOwner.api.get),
        remove: call(accountOwner.api.remove),
        restoreSigner: call(accountOwner.api.restoreSigner),
        attachSigner: call(accountOwner.api.attachSigner),
        detachSigner: call(accountOwner.api.detachSigner),
      }),
      addresses: Object.freeze({
        current: call(runtimeOwner.session.addresses.current),
        next: call(runtimeOwner.session.addresses.next),
        list: call(runtimeOwner.session.addresses.list),
        at: call(runtimeOwner.session.addresses.at),
        // ZIP 333 Bonsai address (#453): `reused` warns that payers can link payments.
        bonsai: call(async (args: Parameters<WalletAddressesApi['bonsai']>[0]) => {
          const issued = await runtimeOwner.session.addresses.bonsai(
            snapshot(args, ['accountId', 'mnemonic', 'passphrase', 'pqOnly', 'signal']),
          );
          return Object.freeze({ address: issued.address, reused: !issued.fresh });
        }),
      }),
      // ZIP 333 Bonsai receive discovery (#453): upstream decides every read; the light
      // client only fetches them. Unsupported servers fail METHOD_NOT_SUPPORTED first.
      bonsai: Object.freeze({
        sync: call(async (args: BonsaiSyncArgs) => {
          const { accountId, signal } = snapshot(args, ['accountId', 'signal']);
          if (typeof accountId !== 'string') throw invalidArgument();
          if (!light) {
            throw failure('OBSERVATION_UNAVAILABLE', 'sync', 'configure', 'No light client is configured.');
          }
          const op: Op = signal ? { signal } : {};
          const native: PqHistoryCall = async (_op, input) => {
            const replies = JSON.stringify((JSON.parse(input) as { replies: object }).replies);
            return JSON.stringify(await runtimeOwner.session.bonsai.sync({ accountId, replies, confirmations, ...op }));
          };
          const source = lightBonsaiSource(light, lightPqAddressReads(light), op);
          return Object.freeze(await syncBonsaiReceive(source, native, accountId)) as BonsaiSyncResult;
        }),
        read: call(async (args: BonsaiReadArgs) => {
          const { accountId, signal } = snapshot(args, ['accountId', 'signal']);
          if (typeof accountId !== 'string') throw invalidArgument();
          const op: Op = signal ? { signal } : {};
          const native = async () => JSON.stringify(
            await runtimeOwner.session.bonsai.read({ accountId, confirmations, ...op }),
          );
          return Object.freeze(await readBonsaiReceive(native, accountId)) as BonsaiReceiveState;
        }),
        propose: call(async (args: BonsaiProposeArgs) => {
          const input = snapshot(args, ['accountId', 'to', 'amount', 'signal']);
          return bonsaiSends().propose(input, input.signal);
        }),
        sign: call(async (args: BonsaiSignArgs) => {
          const input = snapshot(args, ['paymentId', 'funding', 'mnemonic', 'passphrase', 'signal']);
          return bonsaiSends().sign(input, input.signal);
        }),
        exportPczt: call(async (args: BonsaiPaymentArgs) => {
          const input = snapshot(args, ['paymentId', 'signal']);
          return bonsaiSends().exportPczt(input, input.signal);
        }),
        importPczt: call(async (args: BonsaiImportArgs) => {
          const input = snapshot(args, ['paymentId', 'pczt', 'funding', 'signal']);
          return bonsaiSends().importPczt(input, input.signal);
        }),
        cancel: call(async (args: BonsaiPaymentArgs) => {
          const input = snapshot(args, ['paymentId', 'signal']);
          return bonsaiSends().cancel(input, input.signal);
        }),
        broadcast: call(async (args: BonsaiPaymentArgs) => {
          const input = snapshot(args, ['paymentId', 'signal']);
          return bonsaiSends().broadcast(input, input.signal);
        }),
      }),
      pczt: Object.freeze({
        export: call(proposals.export.bind(proposals)),
        import: call(proposals.import.bind(proposals)),
      }),
      operations: Object.freeze({
        abandon: call(paymentOwner.operations.abandon),
        get: call(paymentOwner.operations.get),
        list: call(paymentOwner.operations.list, true),
        resume: call(paymentOwner.operations.resume),
      }),
      propose: call(propose),
      send: call(execute.send),
      shield: call(execute.shield),
      build: call(args => proposals.build(args)),
      prove: call(args => proposals.prove(args)),
      sign: call(walletSign(proposals, runtimeOwner.session, accountOwner)),
      finalize: call(args => paymentOwner.finalize(args)),
      broadcast: call(args => paymentOwner.broadcast(args)),
      getBalance: call(
        args => runtimeOwner.session.getBalance({ ...snapshot(args, ['accountId', 'signal']), confirmations }),
      ),
      getHistory: call(runtimeOwner.session.getHistory),
      getTransaction: call(runtimeOwner.session.getTransaction),
      listNotes: call(runtimeOwner.session.listNotes),
      listUtxos: call(runtimeOwner.session.listUtxos),
      sync: call(args => syncOwner.sync(args), true),
      getSyncStatus: call(args => syncOwner.getSyncStatus(args), true),
      rewind: call(args => syncOwner.rewind(args), true),
      recoverReceivers: call(async (args) => {
        const owned = snapshot(args, ['accountId', 'signal']) as { accountId: unknown; signal?: AbortSignal };
        if (!pir.receiver) {
          throw failure('METHOD_NOT_SUPPORTED', 'sync', 'configure',
            'Private receiver recovery is not configured (pir.receiver).');
        }
        if (typeof owned.accountId !== 'string') throw invalidArgument();
        const round = { accountId: owned.accountId, origin: pir.receiver.origin };
        return await runReceiverRound(runtimeOwner.session, round, {
          ...pirRun, ...(owned.signal ? { signal: owned.signal } : {}),
        });
      }),
      privateStatus: call(async (args) => {
        const owned = snapshot(args, ['txid', 'earliestInclusion', 'requiredThrough', 'signal']) as
          { txid: unknown; earliestInclusion?: unknown; requiredThrough?: unknown; signal?: AbortSignal };
        if (!pir.status) {
          throw failure('METHOD_NOT_SUPPORTED', 'observation', 'configure',
            'Private status is not configured (pir.status).');
        }
        const height = (value: unknown) => value === undefined
          || (Number.isInteger(value) && (value as number) >= 0 && (value as number) < 2 ** 32);
        if (typeof owned.txid !== 'string' || !/^[0-9a-f]{64}$/.test(owned.txid)
          || !height(owned.earliestInclusion) || !height(owned.requiredThrough)) throw invalidArgument();
        const first = await runtimeOwner.session.pir.statusStart({
          origin: pir.status.origin,
          txid: owned.txid,
          nowMs: Date.now(),
          ...(owned.earliestInclusion === undefined ? {} : { earliestInclusion: owned.earliestInclusion as number }),
          ...(owned.requiredThrough === undefined ? {} : { requiredThrough: owned.requiredThrough as number }),
        });
        return await runPirTask(runtimeOwner.session, first, {
          ...pirRun, ...(owned.signal ? { signal: owned.signal } : {}),
        }) as PrivateStatus;
      }),
      watchSync(args = {}): AsyncIterableIterator<SyncStatus> {
        check();
        const owned = snapshot(args, ['signal']);
        let iterator: ReturnType<WalletSync['watchSync']> | undefined,
          pending: ReturnType<typeof operation> | undefined,
          done = false,
          reading = false;
        const finish = () => {
          done = true;
          pending?.close();
        };
        const read = call(async () => iterator!.next());
        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          async next() {
            check();
            if (done) return { done: true as const, value: undefined };
            if (reading) {
              throw failure(
                'RESOURCE_LIMIT',
                'sync',
                'configure',
                'Concurrent sync observation reads are unsupported.',
              );
            }
            reading = true;
            try {
              if (!iterator) {
                admitSignal(owned.signal);
                pending = composedOperation(owned.signal ? [owned.signal, stopped.signal] : [stopped.signal]);
                pending.check();
                iterator = syncOwner.watchSync({ signal: pending.signal });
              }
              const result = await read({});
              if (result.done) finish();
              return result;
            } catch (error) {
              finish();
              throw error;
            } finally {
              reading = false;
            }
          },
          async return() {
            finish();
            return iterator ? iterator.return!() : { done: true as const, value: undefined };
          },
        };
      },
      close() {
        if (closing) return closing;
        closing = closeWithin(Promise.resolve().then(async () => {
          const results = await Promise.allSettled(draining);
          await Promise.allSettled([...active]);
          let closeError: unknown;
          try {
            await accountOwner.close();
          } catch (error) {
            closeError = error;
          }
          const failed = results.find(value => value.status === 'rejected');
          if (failed?.status === 'rejected') throw failed.reason;
          if (closeError) throw closeError;
        }), runtimeOwner.session);
        stopped.abort();
        const draining = [syncOwner.stop(), paymentOwner.close()];
        return closing;
      },
    };
    // React Native: the wallet's native engine, read by @zcashlabs/zcash.js-voting. Not public API.
    if (wallet.engine) {
      Object.defineProperty(api, Symbol.for('@zcashlabs/zcash.js/native-engine'), { value: wallet.engine });
    }
    return Object.freeze(api);
  } catch (error) {
    const cleanup = (async () => {
      await Promise.allSettled([sync?.stop(), payments?.close()]);
      if (accounts) await accounts.close().catch(() => { });
      else await wallet?.close().catch(() => { });
    })();
    // A runtime that stopped answering does not hold the failed startup either (#381).
    await (wallet ? closeWithin(cleanup, wallet.session) : cleanup).catch(() => { });
    throw error;
  } finally {
    pending.close();
    // Every path, including failures before the runtime opened, zeroes the SDK's copy (#113).
    clearStorageKey(ownedStorage);
  }
}

async function walletFromEndpoint(endpoint: string, options: WalletEndpointOptions | undefined): Promise<WalletClient> {
  const input = snapshot(options, [
    'network', 'transportOptions', 'storage', 'runtime', 'confirmations', 'observation',
    'transactionPolicy', 'proving', 'recovery', 'pir', 'signal',
  ]) as unknown as WalletEndpointOptions;
  admitSignal(input.signal);
  if (input.signal?.aborted) throw startupAborted();
  // Own nested configuration before awaiting network initialization.
  const runtime = runtimeOptions(input.runtime);
  const storage = walletStorage(input.storage, reactNative || runtime.engine !== undefined);
  try {
    requireNativeProving(input.proving);
    return await walletFromEndpointWith(endpoint, input, runtime, storage);
  } finally {
    clearStorageKey(storage);
  }
}

async function walletFromEndpointWith(endpoint: string, input: WalletEndpointOptions,
  runtime: ReturnType<typeof runtimeOptions>, storage: WalletStorage): Promise<WalletClient> {
  const policy = input.transactionPolicy === undefined ? undefined : policyCopy(input.transactionPolicy);
  const confirmations = confirmationsPolicy(input.confirmations === undefined
    ? policy?.confirmations ?? { trusted: 3, untrusted: 3, allowZeroConfirmationShielding: false }
    : input.confirmations);
  const observation = observationOptions(input.observation === undefined
    ? { pollIntervalMs: 5000, maxBufferedUpdates: 16 }
    : input.observation);
  const recovery = recoveryPolicy(input.recovery === undefined ? { mode: 'offline' } : input.recovery, true, true);
  const proving = input.proving === undefined ? undefined : provingOptions(input.proving);
  const transactionPolicy = policy ?? policyCopy({
    spendPools: ['ironwood'],
    transparent: 'disallow',
    changePool: 'ironwood',
    feeRule: 'zip317-standard',
    confirmations,
    expiry: { kind: 'offset', blocks: 80 },
    lockExpiryBlocks: 20,
    shieldingThreshold: 10000n,
    freshness: { mode: 'require-synced', maxLagBlocks: 0 },
  });
  const light = await createLightClient(endpoint, {
    ...(input.network === undefined ? {} : { network: input.network }),
    ...(input.transportOptions === undefined ? {} : { transportOptions: input.transportOptions }),
  });
  return createWalletClient({
    network: light.network,
    light,
    broadcaster: light,
    storage,
    runtime,
    confirmations,
    observation,
    recovery,
    transactionPolicy,
    ...(proving === undefined ? {} : { proving }),
    ...(input.pir === undefined ? {} : { pir: input.pir }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

export function createZcashClient(args: ZcashClient): ZcashClient {
  const input = snapshot(args, ['public', 'light', 'wallet']);
  const network = dataField(input.wallet, 'network') as Network;
  networkBinding(network);
  matching(input.public, network);
  matching(input.light, network);
  return Object.freeze(input);
}
