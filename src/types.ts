/** Shared SDK contracts. Runtime exports and function signatures are owned by index.ts
 * and their implementation modules. Types alone do not establish backend support.
 */

declare const opaque: unique symbol;
type Brand<T, K extends string> = T & { readonly [opaque]: K };
export type AccountId = Brand<string, 'database-account-uuid'>;
export type AccountIndex = Brand<number, 'zip32-account-index'>;
export type DiversifierIndex = Brand<bigint, '88-bit-diversifier-index'>;
export type TxId = Brand<string, 'display-txid'>;
export type BlockHash = Brand<string, 'display-block-hash'>;
export type Pool = 'transparent' | 'sapling' | 'ironwood';
export type ShieldedPool = Exclude<Pool, 'transparent'>;
/** Orchard is a receiver encoding reused by Ironwood, never a v1 Pool. */
export type ReceiverType = 'p2pkh' | 'p2sh' | 'sapling' | 'orchard' | 'bonsai';
export type SecretInput = Uint8Array;
export type NonEmpty<T> = readonly [T, ...T[]];
export interface Op { readonly signal?: AbortSignal }
export interface Disposable { dispose(): Promise<void> }

export type BuiltinNetwork = 'mainnet' | 'testnet';
/** Validated protocol descriptor, from a package preset or an explicit definition. */
export interface Network {
  readonly [opaque]: 'network';
  readonly identity: string;
  readonly genesisHash: BlockHash;
}
/** Complete deployment consensus schedule. Null means an upgrade is inactive. */
export interface NetworkParameters {
  readonly encoding: 'main' | 'test' | 'regtest';
  readonly Overwinter: number | null;
  readonly Sapling: number | null;
  readonly Blossom: number | null;
  readonly Heartwood: number | null;
  readonly Canopy: number | null;
  readonly Nu5: number | null;
  readonly Nu6: number | null;
  readonly Nu6_1: number | null;
  readonly Nu6_2: number | null;
  readonly Nu6_3: number | null;
  /** Omit for a legacy version-1 schedule; null explicitly disables NU7 in version 2. */
  readonly Nu7?: number | null;
  /** Omit for a version-1 or version-2 schedule; null explicitly disables NU8 in version 3 (requires Nu7). */
  readonly Nu8?: number | null;
}
export interface NetworkDefinition {
  readonly identity: string;
  readonly genesisHash: BlockHash;
  /** Exact versioned consensus/encoding parameter document; schema is a G4 gate. */
  readonly parameters: Uint8Array;
  readonly parametersFormat: string;
}
/** Endpoint shorthand. Omitted network selects mainnet, never endpoint auto-detection. */
export interface LightClientOptions {
  readonly network?: BuiltinNetwork | Network | NetworkDefinition;
  readonly transportOptions?: Partial<TransportOptions>;
}
/** JSON-RPC endpoint shorthand; transport and observation reads remain bounded. */
export interface PublicClientOptions {
  readonly network?: BuiltinNetwork | Network | NetworkDefinition;
  readonly transportOptions?: Partial<TransportOptions>;
  readonly observation?: Partial<ObservationOptions>;
}
export interface ConsensusContext {
  readonly network: Network;
  readonly targetHeight: number;
  readonly branchId: number;
}
export interface SourceObservation {
  readonly sourceId: string; // caller label, never a credential-bearing endpoint
  readonly observedAt: string; // UTC ISO-8601
}
export interface ChainPoint { readonly height: number; readonly hash: BlockHash }
export interface ChainTip extends ChainPoint, SourceObservation { }
export type BlockSelector = { readonly height: number; readonly hash?: never }
  | { readonly hash: BlockHash; readonly height?: never };
export interface HeightRange { readonly fromHeight: number; readonly toHeight: number }

/**
 * The part of `fetch` the SDK uses, for `transportOptions.fetch`, `pir.fetch` and
 * `downloadProvingParameters({ fetch })`. The global fetch (DOM or Node), undici's
 * fetch and `expo/fetch` all satisfy it. Of the fetch types it names only `Headers` and
 * `AbortSignal`, which React Native and Node declare too, so it also typechecks without
 * the DOM lib (React Native's tsconfig).
 */
export type FetchLike = (url: string, init: FetchLikeInit) => Promise<FetchLikeResponse>;
/** The request options the SDK passes to a {@link FetchLike}. */
export interface FetchLikeInit {
  readonly method?: string;
  readonly headers?: Headers | Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
  readonly credentials?: 'omit';
  readonly redirect?: 'error' | 'follow';
  readonly cache?: 'no-store';
  readonly referrer?: '';
  readonly referrerPolicy?: 'no-referrer';
}
/** The response members the SDK reads from a {@link FetchLike}'s result. */
export interface FetchLikeResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: {
    get(name: string): string | null;
    has(name: string): boolean;
    forEach(callback: (value: string, name: string) => void): void;
  };
  /** A ReadableStream of bytes when the fetch streams; read once with arrayBuffer() otherwise. */
  readonly body?: FetchLikeBody | null;
  arrayBuffer(): Promise<ArrayBuffer>;
  /** Final URL and redirect flag, checked where the fetch reports them. */
  readonly url?: string;
  readonly redirected?: boolean;
}
/** The ReadableStream members the SDK uses on a streaming response body. */
export interface FetchLikeBody {
  getReader(): {
    read(): Promise<{ done: false; value: Uint8Array } | { done: true; value?: Uint8Array | undefined }>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
  cancel(): Promise<void>;
}

/** Factories are lazy: protocol/network handshake on first use; no failover. */
export interface TransportOptions {
  readonly sourceId: string;
  readonly timeoutMs: number; // positive per-request deadline
  readonly readRetry: { readonly attempts: number; readonly delayMs: number };
  readonly maxResponseBytes: number;
  /** Omitted = no credentials. Callback results/URLs must never enter diagnostics. */
  readonly headers?: () => Promise<Readonly<Record<string, string>>>;
  /** Optional fetch implementation (default: global fetch at request time). Supplying one
   * selects gRPC-Web for a `grpc` endpoint on every platform; on React Native leave it
   * unset to use the native library's gRPC, which streams with no fetch. Light-client
   * streams over gRPC-Web need ReadableStream response bodies: on React Native, a
   * streaming fetch such as `expo/fetch`. It must honor `signal`, `credentials: 'omit'`
   * and `redirect: 'error'`. React Native's default fetch ignores `redirect` and follows
   * redirects natively: the SDK then refuses a response whose `redirected` flag or final
   * `url` shows a redirect (TRANSPORT_ERROR), but a fetch that reports neither cannot be
   * checked.
   */
  readonly fetch?: FetchLike;
}
export interface HttpTransport { readonly [opaque]: 'http-json-rpc-transport' }
export interface GrpcTransport { readonly [opaque]: 'lightwallet-grpc-transport' }
export type LightUnaryMethod = 'GetLatestBlock' | 'GetLightdInfo' | 'GetTransaction'
  | 'GetAddressUtxos' | 'GetTaddressBalance' | 'GetTreeState' | 'SendTransaction';
export type LightStreamMethod = 'GetSubtreeRoots' | 'GetBlockRange'
  | 'GetTaddressTransactions' | 'GetMempoolStream';
/** Advanced adapter: bounded protobuf payloads at a pinned protocol revision.
 * Host normalizes status/trailers, including browser balance-call adaptation.
 * Iteration is pull-bounded; return()/abort releases streams. No automatic replay.
 */
export interface CustomLightTransport {
  readonly kind: 'custom-lightwallet';
  readonly sourceId: string;
  readonly protocolRevision: string;
  unary(args: { method: LightUnaryMethod; request: Uint8Array } & Op): Promise<Uint8Array>;
  stream(args: { method: LightStreamMethod; request: Uint8Array } & Op): AsyncIterable<Uint8Array>;
}
export interface ObservationOptions {
  readonly pollIntervalMs: number;
  readonly maxBufferedUpdates: number; // positive; overflow errors, never silent loss
}
export interface ZcashClient {
  readonly public: PublicClient;
  readonly light: LightClient;
  readonly wallet: WalletClient;
}

export interface BlockHeader extends SourceObservation {
  readonly point: ChainPoint;
  readonly previousHash: BlockHash;
  readonly time: number; // Unix seconds
  readonly raw: Uint8Array;
}
export interface PublicBlock extends BlockHeader { readonly txids: readonly TxId[] }
export interface Inclusion {
  readonly height: number;
  readonly blockHash: BlockHash | null;
  readonly confirmations: number | null; // only with coherent inclusion/tip identity
}
export interface TransactionObservation extends SourceObservation {
  readonly txid: TxId;
  readonly state: 'notSeen' | 'mempool' | 'mined' | 'offMainChain' | 'unknown';
  readonly inclusion: Inclusion | null;
  readonly tip: ChainPoint | null;
  readonly priorInclusion: Inclusion | null;
}
export interface PublicTransaction extends SourceObservation {
  readonly txid: TxId;
  readonly raw: Uint8Array;
  readonly observation: TransactionObservation;
}
export interface PublicUtxo {
  readonly txid: TxId;
  readonly outputIndex: number;
  readonly address: string;
  readonly value: bigint;
  readonly script: Uint8Array;
  readonly minedHeight: number | null;
}
export interface PublicUtxos extends SourceObservation {
  readonly items: readonly PublicUtxo[];
  readonly tip: ChainPoint | null;
}
export interface TreeState extends SourceObservation {
  readonly network: Network;
  readonly point: ChainPoint;
  readonly sapling: Uint8Array | null;
  readonly ironwood: Uint8Array | null;
  readonly encoded: Uint8Array; // pinned lightwallet TreeState protobuf; network label normalized to configured encoding
}
export interface SubtreeRoot extends SourceObservation {
  readonly pool: ShieldedPool;
  readonly index: bigint;
  readonly root: Uint8Array;
  readonly completingBlock: ChainPoint;
}
export interface SubtreeRequest {
  readonly pool: ShieldedPool;
  readonly startIndex: bigint;
  readonly limit: number; // positive bounded count, no implicit unbounded request
}
export interface BroadcastReport extends SourceObservation {
  readonly txid: TxId; // derived from exact bytes, checked against server result
  readonly outcome: 'acknowledged' | 'rejected' | 'unknown';
  readonly diagnosticCode: string | null; // sanitized code, never raw server text
}
export interface WaitOptions extends Op {
  readonly confirmations?: number; // default 1; positive integer, zero rejects
  readonly timeoutMs?: number; // omitted = no deadline; explicit value must be positive
}
export interface ConfirmedTransaction extends SourceObservation {
  readonly txid: TxId;
  readonly height: number;
  readonly blockHash: BlockHash;
  readonly confirmations: number;
}
/** Optional provider methods fail METHOD_NOT_SUPPORTED; no invented zero/not-found.
 * Broadcast is one attempt, never automatically retried; timeout after dispatch is unknown.
 * Public/light results are endpoint evidence, not full consensus verification.
 */
export interface PublicClient {
  readonly network: Network;
  getTip(args?: Op): Promise<ChainTip>;
  getBlock(args: BlockSelector & Op): Promise<PublicBlock | null>;
  getBlockHeader(args: BlockSelector & Op): Promise<BlockHeader | null>;
  getTransaction(args: { txid: TxId } & Op): Promise<PublicTransaction | null>;
  getTransactionStatus(args: { txid: TxId } & Op): Promise<TransactionObservation>;
  getUtxos(args: { addresses: NonEmpty<string> } & Op): Promise<PublicUtxos>;
  getTreeState(args: BlockSelector & Op): Promise<TreeState>;
  getSubtreeRoots(args: SubtreeRequest & Op): AsyncIterable<SubtreeRoot>;
  broadcastTransaction(args: { bytes: Uint8Array } & Op): Promise<BroadcastReport>;
  waitForTransaction(args: { txid: TxId } & WaitOptions): Promise<ConfirmedTransaction>;
  watchTransaction(args: { txid: TxId } & Op): AsyncIterable<TransactionObservation>;
}
export interface LightServerInfo extends SourceObservation {
  readonly networkIdentity: string;
  readonly vendor: string;
  readonly version: string;
  readonly protocolRevision: string;
  /** GetLightdInfo chain name; absent from custom clients that predate it. */
  readonly chainName?: string;
  /** Whether the server indexes Bonsai (ZIP 333) PQ receivers; absent means no (#453). */
  readonly pqTransparentSupport?: boolean;
}
export interface CompactBlock extends SourceObservation {
  readonly point: ChainPoint;
  readonly previousHash: BlockHash;
  readonly encoded: Uint8Array; // bounded pinned CompactBlock protobuf, including Ironwood
}
export interface LightClient {
  readonly network: Network;
  getTip(args?: Op): Promise<ChainTip>;
  getServerInfo(args?: Op): Promise<LightServerInfo>;
  /** Decode uint64 sentinels before conversion: 0 mempool, all-ones off-main-chain. */
  getTransaction(args: { txid: TxId } & Op): Promise<PublicTransaction | null>;
  getAddressUtxos(args: { addresses: NonEmpty<string> } & Op): Promise<PublicUtxos>;
  getAddressBalance(args: { addresses: NonEmpty<string> } & Op): Promise<{
    value: bigint; sourceId: string; observedAt: string;
  }>;
  getTreeState(args: BlockSelector & Op): Promise<TreeState>;
  getSubtreeRoots(args: SubtreeRequest & Op): AsyncIterable<SubtreeRoot>;
  /**
   * Inclusive range of at most 1,024 blocks; a longer one fails with INVALID_ARGUMENT,
   * detail RANGE_TOO_LARGE. Receiving blocks does not scan a wallet.
   */
  streamCompactBlocks(args: HeightRange & Op): AsyncIterable<CompactBlock>;
  streamAddressTransactions(args: { address: string } & HeightRange & Op): AsyncIterable<PublicTransaction>;
  streamMempool(args?: Op): AsyncIterable<PublicTransaction>;
  broadcastTransaction(args: { bytes: Uint8Array } & Op): Promise<BroadcastReport>;
}

/** Bundled SQLite in wallet WASM; never an injected native SQLite connection.
 * Node filesystem and OPFS are intended durable modes, pending F3 qualification.
 * Memory is explicitly ephemeral; no silent fallback or secret vault.
 * `encryptionKey` (32 bytes; Node filesystem, browser OPFS and native storage) enables
 * authenticated at-rest encryption of the database and journal, in one format for all
 * three. The application owns key derivation and
 * custody; the SDK copies the key and clears its copy after admission.
 */
export type WalletStorage
  = | { readonly kind: 'node-filesystem'; readonly path: string; readonly encryptionKey?: Uint8Array }
    | { readonly kind: 'browser-opfs'; readonly name: string; readonly encryptionKey?: Uint8Array }
    /** React Native, or a native `runtime.engine`: an absolute directory path in the engine's storage. */
    | { readonly kind: 'native-filesystem'; readonly path: string; readonly encryptionKey?: Uint8Array }
    | { readonly kind: 'memory' };
/** Application-pinned canonical manifest; H1.1 defines URL and verification rules. */
export interface WasmArtifact {
  readonly manifestUrl: string; // absolute credential-free HTTPS URL
  readonly manifestSha256: string; // expected lowercase 64-hex SHA-256 of canonical bytes
}
/** Complete executable closure; no unlisted imports or runtime-downloaded code. */
export interface ArtifactFile {
  readonly url: string; // relative path under the manifest directory; H1.1
  readonly sha256: string; // lowercase 64-hex SHA-256 of exact asset bytes
  readonly byteLength: number; // positive safe integer
  readonly kind: 'module' | 'glue' | 'wasm' | 'worker' | 'thread-bootstrap';
  readonly mediaType: 'text/javascript' | 'application/wasm';
}
export interface ArtifactManifest {
  readonly format: 'zcash-artifact/1';
  readonly contractRevision: string;
  readonly abiVersion: string;
  readonly schemas: {
    readonly operations: Readonly<Record<string, string>>;
    readonly protobuf: string;
    readonly networkParameters: string;
    readonly database: string;
    readonly hostServices: Readonly<Record<string, string>>;
  };
  readonly buildSha256: string; // digest of reproducible build/toolchain identity record
  readonly dependencyGraphSha256: string; // digest of complete locked dependency/feature graph
  readonly mode: 'baseline' | 'threaded';
  readonly files: NonEmpty<ArtifactFile>;
}
export interface RuntimeOptions {
  readonly baseline: WasmArtifact;
  readonly threading: { readonly mode: 'baseline' } | {
    readonly mode: 'prefer-threaded';
    readonly artifact: WasmArtifact;
    readonly workers: number;
    readonly startupTimeoutMs: number;
  };
  readonly maxMemoryBytes: number;
  readonly maxQueuedBytes: number;
  readonly maxQueuedJobs: number;
  /**
   * Most blocks sync scans and commits as one batch: 1000 by default, also the native
   * ceiling. Batches also end before the native byte and note-commitment budgets.
   */
  readonly scanBatchSize: number;
  readonly maxPcztBytes: number;
  /** Optional sanitized startup diagnostics; no wallet identifiers or payloads. */
  readonly onDiagnostic?: (event: RuntimeDiagnostic) => void;
  /**
   * A native engine to run the wallet in instead of the bundled WASM, such as the
   * voting engine from `@zcashlabs/zcash.js-voting` on Node or browsers. The wallet
   * then takes `native-filesystem` storage, with paths in the engine's file system.
   */
  readonly engine?: EngineTransport | EngineHost;
}
/**
 * A native engine hosted in a worker (browsers, where the page thread cannot block):
 * the SDK hands it a port, and the engine's worker serves the wallet owner over it
 * with `serveNativeWallet` from `@zcashlabs/zcash.js/engine-host`.
 */
export interface EngineHost {
  connect(port: MessagePort): void;
}
/** The call interface of a native engine: the zcashjs native C ABI, as JavaScript. */
export interface EngineTransport {
  /** Synchronous call; runtime 0 runs stateless functions. Returns an encoded result. */
  call(runtime: number, name: string, args: Uint8Array): Uint8Array;
  /** Owner-thread call resolving with an encoded result. */
  start(runtime: number, name: string, args: Uint8Array): Promise<Uint8Array>;
  createRuntime(): number;
  destroyRuntime(runtime: number): void;
}
export interface RuntimeDiagnostic {
  readonly code: 'BASELINE_SELECTED' | 'THREADED_SELECTED' | 'THREADED_FALLBACK';
  readonly reason: 'requested' | 'prerequisiteMissing' | 'bootstrapFailed' | 'ready';
}
export interface AssetRequirement {
  readonly pool: ShieldedPool;
  readonly circuitVersion: string;
  readonly assetId: string;
  readonly format: string;
  readonly digest: { readonly algorithm: 'sha256' | 'blake2b512'; readonly hex: string };
  readonly byteLength: number;
}
/** Only parameter/circuit assets, never wallet witnesses. Verify pinned digest/length
 * before parsing and on cache retrieval. No project CDN or implicit remote proving.
 */
export interface LocalProvingOptions {
  readonly kind: 'local';
  readonly assets: readonly AssetRequirement[];
  loadAsset(args: { requirement: AssetRequirement } & Op): Promise<Uint8Array>;
  readonly cache: { readonly kind: 'memory'; readonly maxBytes: number } | {
    readonly kind: 'persistent'; readonly namespace: string; readonly maxBytes: number;
  };
  readonly maxConcurrentProofs: 1;
}
export interface ConfirmationsPolicy {
  readonly trusted: number;
  readonly untrusted: number;
  readonly allowZeroConfirmationShielding: boolean;
}
/** Explicit Rust policy inputs; no default SpendPolicy admitting legacy funds. */
export interface TransactionPolicy {
  readonly spendPools: NonEmpty<Pool>;
  readonly transparent: 'disallow' | 'allow-owned';
  readonly changePool: ShieldedPool;
  readonly feeRule: 'zip317-standard';
  readonly confirmations: ConfirmationsPolicy;
  readonly expiry: { readonly kind: 'offset'; readonly blocks: number } | { readonly kind: 'disabled' };
  readonly lockExpiryBlocks: number;
  readonly shieldingThreshold: bigint;
  readonly freshness: { readonly mode: 'require-synced'; readonly maxLagBlocks: number } | {
    readonly mode: 'catch-up'; readonly maxLagBlocks: number; readonly timeoutMs: number;
  };
}
/** Startup recovery policy; specification only. See operations.md.
 * Omitted: online with a 15_000ms total pass deadline when light is supplied,
 * otherwise offline. Both load/reconcile ALL database operations locally.
 */
export type RecoveryPolicy
  = | { readonly mode: 'offline'; readonly rebroadcast?: never; readonly timeoutMs?: never }
    | {
      readonly mode: 'online';
      readonly timeoutMs: number; // positive safe integer; total network pass, not per operation
      /** Omitted = observe only. Requires light + broadcaster and stored consent.
     * Never grants first dispatch, rebuild, signing, proving or endpoint failover.
     * Supported explicit DB restore/import disables retry until fresh reconciliation/consent.
     * External copies/rollback may be undetectable; no cross-copy lifetime budget guarantee.
     */
      readonly rebroadcast?: {

        readonly mode: 'previously-dispatched';

        readonly maxAttempts: number; // positive per-step ceiling across ordinary opens of the non-rolled-back authoritative DB

        readonly minIntervalMs: number; // positive spacing; strictest adopted value persists

      };
    };
/** Immutable startup summary, not payment completion or a background job handle.
 * Counts are checked nonnegative safe integers, counting operations, not steps.
 */
export interface RecoveryReport {

  readonly local: 'complete';

  readonly operations: number; // all records in the captured database inventory

  readonly observation: 'offline' | 'complete' | 'incomplete'; // online complete iff no deferred observation candidates

  readonly observedOperations: number; // fully observed candidates, independent of later dispatch failure

  readonly deferredOperations: number; // candidates still needing observation, not failed dispatches

  readonly lastError: ErrorInfo | null; // last sanitized network/dispatch failure, even with complete observation; timeout uses TIMEOUT

}
export interface WalletOptions extends Op {
  readonly recovery?: RecoveryPolicy;
  readonly network: Network;
  readonly storage: WalletStorage;
  readonly runtime?: Partial<RuntimeOptions>;
  readonly confirmations: ConfirmationsPolicy; // applies to query accounting as well
  /** Omitted = no scan/startup observation route; never invent an endpoint. */
  readonly light?: LightClient;
  /** Omitted = no submission route, even if light is present. */
  readonly broadcaster?: PublicClient | LightClient;
  /** Omitted = no planning/send policy. Must match query confirmations. */
  readonly transactionPolicy?: TransactionPolicy;
  /** Omitted = bundled local proving assets, loaded on demand. A UFVK never grants spending authority. */
  readonly proving?: LocalProvingOptions;
  readonly observation: ObservationOptions;
  /** Private retrieval over PIR (#88). Omitted = no PIR traffic. */
  readonly pir?: PirOptions;
}
/** Private retrieval over PIR: each product is opt-in, with an HTTPS server origin. */
export interface PirOptions {
  /** Transaction status without telling the server which transaction. */
  readonly status?: { readonly origin: string };
  /** Recovery of payments sent to the wallet's one-time Ironwood receivers. */
  readonly receiver?: { readonly origin: string };
  /**
   * Completing protected Ironwood notes during sync, by tree position: those transactions
   * are then never fetched from lightwalletd. Needs a native or WASI engine
   * (`runtime.engine`, or React Native): the PIR client needs a clock the browser WASM
   * wallet lacks.
   */
  readonly enhance?: { readonly origin: string };
  /** Performs every PIR request; defaults to the global fetch. */
  readonly fetch?: FetchLike;
  /** Bound on each PIR request, headers through body. Default 60,000. */
  readonly timeoutMs?: number;
}
/** What one private receiver recovery round did. */
export interface ReceiverRecovery {
  readonly recorded: number;
  readonly deferred: number;
  readonly upgradeRequired: boolean;
  readonly awaitingAdmission: number;
  readonly waitsForRetry: boolean;
  readonly waitsForPublication: boolean;
}
/** A transaction's chain status, observed privately. */
export interface PrivateStatus {
  readonly state: 'notFound' | 'mempool' | 'mined' | 'forked';
  readonly height?: number;
}
/** Connected wallet defaults; storage is always an explicit durability choice. */
export interface WalletEndpointOptions extends
  Omit<WalletOptions, 'network' | 'light' | 'broadcaster' | 'confirmations' | 'observation'>,
  LightClientOptions {
  readonly confirmations?: ConfirmationsPolicy;
  readonly observation?: ObservationOptions;
}

export interface ViewKeyHandle extends Disposable {
  readonly [opaque]: 'viewing-handle';
  readonly kind: 'ufvk' | 'uivk';
}
export interface AccountDescriptor {
  readonly network: Network;
  readonly viewing: ViewKeyHandle;
  readonly components: readonly ReceiverType[];
  readonly enabledPools: readonly Pool[];
  readonly provenance: null | { readonly accountIndex: AccountIndex; readonly scheme: 'zip32-and-bip44' };
}
export interface AccountRecord {
  readonly id: AccountId;
  readonly name: string | null;
  readonly birthdayHeight: number;
  readonly accountIndex: AccountIndex | null;
  readonly viewOnly: boolean; // tracking only, never secret possession
  readonly signerAttached: boolean;
}
export interface Birthday {
  readonly network: Network;
  readonly firstScanHeight: number;
  readonly priorTreeState: Uint8Array;
  readonly recoverUntilExclusive?: number; // omitted = no recovery boundary
  readonly source: 'checkpoint' | 'light-client';
}
/** Mnemonic accounts use all supported pools; pool selection is not an onboarding option. */
export interface AccountCreate extends Op {
  readonly mnemonic: SecretInput; // UTF-8; all checksum-valid BIP39 12/15/18/21/24 counts
  readonly passphrase?: SecretInput; // omitted = empty BIP39 passphrase; NFKD required
  readonly name?: string; // omitted = null
  /** Omitted = derived from the wallet's last completed sync (SYNC_REQUIRED before one).
   * A checkpoint from resolveBirthday works on an unsynced wallet, as for import. */
  readonly birthday?: Birthday;
}
export interface MnemonicImport extends Omit<AccountCreate, 'birthday'> {
  readonly accountIndex: AccountIndex;
  readonly birthday: Birthday | 'fullScan'; // never current-tip recovery
}
export interface ViewingImport extends Op {
  readonly viewingKey: string; // UFVK only; UIVK wallet import rejects
  readonly birthday: Birthday | 'fullScan';
  readonly name?: string; // omitted = null
  readonly viewOnly?: boolean; // default false; retains spend state, supplies no signer
  readonly enabledPools?: NonEmpty<Pool>; // omitted = all three, missing authority rejects
}
export interface CreatedAccount { readonly account: AccountRecord; readonly signer: MemorySigner }
export interface AccountsApi {
  /** Without `birthday`: derive AccountBirthday internally from one coherent wallet DB
   * snapshot after explicit sync. No network request or implicit sync. Unavailable/stale
   * local chain/tree state fails SYNC_REQUIRED before mutation (see accounts-signers.md).
   * With `birthday` (a checkpoint, not 'fullScan'): no sync needed, as for import.
   * Zakura chooses the next seed-relative index.
   * Returned signer is caller-owned, memory-only and UNATTACHED.
   */
  create(args: AccountCreate): Promise<CreatedAccount>;
  import(args: MnemonicImport): Promise<CreatedAccount>;
  import(args: ViewingImport): Promise<AccountRecord>;
  list(args?: Op): Promise<readonly AccountRecord[]>;
  get(args: { accountId: AccountId } & Op): Promise<AccountRecord | null>;
  /** Reject unresolved operations/locks; local history deletion cannot erase funds. */
  remove(args: { accountId: AccountId; acknowledge: 'deletes-local-history' } & Op): Promise<void>;
  /** Restore caller-owned, unattached authority for an existing mnemonic-derived account.
   * Verifies the mnemonic/passphrase against its viewing key without changing wallet history.
   */
  restoreSigner(
    args: { accountId: AccountId; mnemonic: SecretInput; passphrase?: SecretInput } & Op,
  ): Promise<MemorySigner>;
  attachSigner(args: { accountId: AccountId; signer: Signer } & Op): Promise<SignerBinding>;
  detachSigner(args: { accountId: AccountId } & Op): Promise<void>;
}
export interface SignerBinding extends Disposable {
  readonly accountId: AccountId;
  readonly state: 'ready' | 'recovery-required'; // attachment cannot upgrade true view-only tracking
}
export type AddressRequest
  = | { readonly format: 'transparent' }
    | { readonly format: 'unified' }
    | ({ readonly format: 'unified'; readonly transparent: 'require' | 'omit' | 'allow' } & (
    { readonly sapling: 'require'; readonly ironwood: 'require' | 'omit' }
    | { readonly sapling: 'omit'; readonly ironwood: 'require' }
  ));
export interface AddressRecord {
  readonly address: string;
  readonly receiverTypes: readonly ReceiverType[];
  readonly intendedPools: readonly Pool[];
  readonly index: DiversifierIndex;
}
export interface AccountAddressArgs extends Op {
  readonly accountId: AccountId;
  /** Omitted or unified-only = AllAvailableKeys: links every available supported
   * receiver and permits transparent receipt. No required-receiver fallback.
   */
  readonly request?: AddressRequest;
}
/** Bonsai (ZIP 333 post-quantum transparent) receive address request (#453). */
export interface BonsaiAddressArgs extends Op {
  readonly accountId: AccountId;
  /** The account's phrase: derives the public PQ keys for this call only; never stored. */
  readonly mnemonic: SecretInput;
  readonly passphrase?: SecretInput; // omitted = empty BIP39 passphrase
  /** true = a Revision 2 UA with the Bonsai receiver only; default adds Ironwood. */
  readonly pqOnly?: boolean;
}
/** Bonsai key provisioning for discovery (#455 B6). */
export interface BonsaiProvisionArgs extends Op {
  readonly accountId: AccountId;
  /** The account's phrase: derives the public PQ keys for this call only; never stored. */
  readonly mnemonic: SecretInput;
  readonly passphrase?: SecretInput; // omitted = empty BIP39 passphrase
}
export interface BonsaiProvision {
  /** false when every key discovery asked for was already provisioned. */
  readonly provisioned: boolean;
}
export interface BonsaiAddress {
  readonly address: string; // Revision 2 unified address
  /** true when every provisioned PQ key is already exposed and this address repeats an
   * earlier one: payers can link payments to it (ZIP 333). Hand it out knowingly. */
  readonly reused: boolean;
}
/** Bonsai (ZIP 333) PQ transparent balance at the indexed tip (#453); zatoshis. */
export interface BonsaiBalance {
  readonly tipHeight: number;
  readonly tipHash: string; // protocol byte order hex
  readonly spendable: bigint;
  readonly locked: bigint;
  readonly pending: bigint;
  readonly total: bigint;
}
/** One received Bonsai output. */
export interface BonsaiReceipt {
  readonly txid: string;
  readonly outputIndex: number;
  readonly keyIndex: number;
  readonly value: bigint;
  readonly minedHeight: number;
  readonly spentBy: string | null;
}
export interface BonsaiSyncArgs extends Op { readonly accountId: AccountId }
export interface BonsaiReadArgs extends Op { readonly accountId: AccountId }
export type BonsaiSyncResult
  = | { readonly status: 'complete'; readonly balance: BonsaiBalance; readonly history: readonly BonsaiReceipt[] }
  /** Keys `start..end` must be provisioned first: call `bonsai.provision` with the phrase. */
    | { readonly status: 'provision'; readonly start: number; readonly end: number };
export interface BonsaiReceiveState {
  /** null while discovery does not cover the tip: before the first sync, or after a rewind. */
  readonly balance: BonsaiBalance | null;
  /** Empty whenever `balance` is null: a rewind's stale mined or spent facts are never shown. */
  readonly history: readonly BonsaiReceipt[];
}
/** Bonsai receive discovery; separate from `getBalance`, which covers shielded/transparent pools. */
export interface WalletBonsaiApi {
  /** Discovers receipts over the light client; METHOD_NOT_SUPPORTED without pqTransparentSupport. */
  sync(args: BonsaiSyncArgs): Promise<BonsaiSyncResult>;
  /** Stored balance and receipts; no server request. */
  read(args: BonsaiReadArgs): Promise<BonsaiReceiveState>;
  /**
   * Derives and stores the account's missing PQ public keys from the phrase, issuing no
   * address: the step a `provision` sync result asks for. A restored account issues its
   * Bonsai address (`addresses.bonsai`) once discovery completes (#455 B6).
   */
  provision(args: BonsaiProvisionArgs): Promise<BonsaiProvision>;
  /** Selects discovered Bonsai coins, reserves them and saves a PCZT v3 signing request. */
  propose(args: BonsaiProposeArgs): Promise<BonsaiPayment>;
  /** Signs the SAVED request with the phrase (this call only), verifies and stores it. */
  sign(args: BonsaiSignArgs): Promise<BonsaiSigned>;
  /** The saved signing request, for an external signer. */
  exportPczt(args: BonsaiPaymentArgs): Promise<BonsaiPcztExport>;
  /** Stores an external signer's reply; it must combine with the saved request. */
  importPczt(args: BonsaiImportArgs): Promise<BonsaiSigned>;
  /**
   * Releases an unsigned payment's reserved coins; false when nothing was cancelled. A
   * request that left the wallet (every `propose` here exports one) may carry an external
   * signature, so it needs `confirmNoExternalSignature: true` (else INVALID_ARGUMENT,
   * detail CONFIRMATION_REQUIRED); an unexported draft needs none.
   */
  cancel(args: BonsaiCancelArgs): Promise<{ readonly cancelled: boolean }>;
  /**
   * Submits a signed payment. Upstream first checks discovery and funding against the
   * light server's current block, then the exact stored signed bytes go to
   * `broadcastTransaction`, through the shared journal for an operation id. Only a
   * configured `rebroadcast` recovery policy resends automatically, and only identical bytes
   * of a previously dispatched attempt; calling again after a transport failure or an
   * `unknown` outcome is safe and submits the same bytes.
   */
  broadcast(args: BonsaiPaymentArgs): Promise<BonsaiBroadcast>;
}
/** Outcome of submitting a signed Bonsai payment (`rejected` fails SUBMISSION_REJECTED). */
export interface BonsaiBroadcast {
  readonly paymentId: string;
  readonly txid: TxId;
  readonly outcome: 'acknowledged' | 'unknown';
  readonly sourceId: string;
  readonly observedAt: string;
}
/** A Bonsai (ZIP 333) payment from an account's discovered PQ transparent coins (#453). */
export interface BonsaiProposeArgs extends Op {
  readonly accountId: AccountId;
  readonly to: string; // a Bonsai (Revision 2) or other address this pool can pay
  readonly amount: bigint | 'max'; // zatoshis; 'max' sends everything spendable less the fee
}
export interface BonsaiPaymentArgs extends Op { readonly paymentId: string }
export interface BonsaiCancelArgs extends BonsaiPaymentArgs { readonly confirmNoExternalSignature?: boolean }
export interface BonsaiPayment {
  readonly paymentId: string;
  readonly pczt: Uint8Array; // PCZT v3 signing request
  readonly recipientValue: bigint;
  readonly changeValue: bigint;
  readonly fee: bigint;
  /** Txids whose outputs the payment spends; pass them back to `sign` / `importPczt`. */
  readonly funding: readonly TxId[];
  readonly txVersion: number;
  readonly pcztVersion: number;
}
export interface BonsaiPcztExport {
  readonly paymentId: string;
  readonly pczt: Uint8Array;
  readonly funding: readonly TxId[];
}
export interface BonsaiSignArgs extends BonsaiPaymentArgs {
  /** The `funding` txids from `propose`: checked, not fetched, for an operation id (the wallet
   * retains them); fetched over the light client only for a legacy payment UUID. */
  readonly funding: readonly TxId[];
  readonly mnemonic: SecretInput; // for this call only; never stored
  readonly passphrase?: SecretInput; // omitted = empty BIP39 passphrase
}
export interface BonsaiImportArgs extends BonsaiPaymentArgs {
  readonly pczt: Uint8Array; // the signer's PCZT v3 reply
  readonly funding: readonly TxId[];
}
/** A signed, verified payment. Submit it with `wallet.broadcast({ operationId })` for an operation
 * id, or `wallet.bonsai.broadcast({ paymentId })` for a legacy payment UUID. */
export interface BonsaiSigned { readonly paymentId: string; readonly status: 'signed' }
export interface WalletAddressesApi {
  /** Issues a Bonsai address; SYNC_REQUIRED for restored/imported accounts (see docs). */
  bonsai(args: BonsaiAddressArgs): Promise<BonsaiAddress>;
  current(args: AccountAddressArgs): Promise<string | null>; // local read; never allocates
  next(args: AccountAddressArgs): Promise<AddressRecord>; // commits exposure before return
  list(args: { accountId: AccountId } & Op): Promise<readonly AddressRecord[]>;
  at(args: AccountAddressArgs & { index: DiversifierIndex }): Promise<AddressRecord>; // exact-index write
}
export interface ViewingApi {
  export(args: {
    account: AccountDescriptor;
    format: 'ufvk' | 'uivk';
    acknowledge: 'discloses-viewing-authority';
  } & Op): Promise<string>;
  toIncoming(args: { account: AccountDescriptor } & Op): Promise<AccountDescriptor>;
}
export interface DecodedAddress {
  readonly network: Network;
  readonly encoded: string;
  readonly knownReceivers: readonly ReceiverType[];
  readonly unknownTypecodes: readonly number[];
}
export interface SelectedReceiver { readonly pool: Pool; readonly type: ReceiverType; readonly bytes: Uint8Array }
export interface AddressApi {

  derive(
    args: { account: AccountDescriptor; index: DiversifierIndex; request?: AddressRequest } & Op
  ): Promise<AddressRecord>;

  find(
    args: { account: AccountDescriptor; start: DiversifierIndex; request?: AddressRequest; maxAttempts: number } & Op
  ): Promise<AddressRecord>;

  decode(args: { network: Network; address: string } & Op): Promise<DecodedAddress>;

  selectReceiver(
    args: { address: DecodedAddress; pool: Pool; context: ConsensusContext } & Op
  ): Promise<SelectedReceiver>;

}

/** Adapter negotiation tuples, not a caller configuration/support matrix.
 * No concrete Ledger adapter is included or claimed supported.
 */
export interface SignerCapabilities {
  readonly revision: string;
  readonly networks: readonly string[];
  readonly authorizations: readonly {
    readonly pool: Pool;
    readonly txVersion: number;
    readonly branchIds: readonly number[];
    readonly circuitVersions: readonly string[];
    readonly pcztVersions: readonly number[];
    readonly proofState: 'required' | 'not-required' | 'either';
    readonly requiredFields: readonly string[]; // versioned profile IDs, unknown values reject
    readonly review: 'device' | 'application';
  }[];
  readonly accountDiscovery: 'explicit-index' | 'enumeration' | 'imported-only';
  readonly exportableViewing: readonly ('ufvk' | 'uivk')[];
  readonly maxPcztBytes: number;
}
export type SignerSelector = { readonly kind: 'derived'; readonly accountIndex: AccountIndex }
  | { readonly kind: 'imported'; readonly keyId: string }
  | { readonly kind: 'fingerprint'; readonly fingerprint: string };
export interface Signer {
  getCapabilities(args?: Op): Promise<SignerCapabilities>;
  getAccount(args: { network: Network; selector: SignerSelector } & Op): Promise<AccountDescriptor>;
  authorize(args: SigningRequest & Op): Promise<SigningResult>;
}
/** Internal opaque USK access enables the fused local route; never exported bytes. */
export interface MemorySigner extends Signer, Disposable { readonly [opaque]: 'memory-signer' }
export interface SigningRequest {
  readonly requestId: string;
  readonly pczt: Uint8Array;
  readonly context: ConsensusContext;
  readonly accountIds: NonEmpty<AccountId>; // routing hints, never proof of correspondence
  readonly capabilityRevision: string;
  readonly reviewCommitment: string;
}
export interface SigningResult { readonly requestId: string; readonly pczt: Uint8Array }

export type MemoInput = { readonly text: string; readonly bytes?: never }
  | { readonly bytes: Uint8Array; readonly text?: never };
export interface Payment { readonly to: string; readonly amount: bigint; readonly memo?: MemoInput }
export type SendIntent = {
  readonly accountId: AccountId;
  readonly idempotencyKey?: string;
  readonly maxFee?: bigint;
  /** Omitted or 'policy' = the configured TransactionPolicy (an ordinary v6 payment). */
  readonly funding?: 'policy';
} & ((Payment & { readonly payments?: never }) | {
  readonly payments: NonEmpty<Payment>; readonly to?: never; readonly amount?: never; readonly memo?: never;
});
/**
 * Where a payment's inputs come from (#459). `policy` keeps the configured
 * TransactionPolicy; `ironwood` and `bonsai` make a post-quantum (v7) payment that the
 * wallet's Rust engine routes. Never inferred: an ordinary payment stays ordinary.
 */
export type PaymentFunding = 'policy' | 'ironwood' | 'bonsai';
/**
 * A single-recipient post-quantum (NU8 v7) payment (#459). No memo, batching or shielding.
 * - `funding: 'ironwood'` pays a Bonsai receiver from the account's Ironwood notes; it
 *   needs `allowBonsaiRecipient: true`. An ordinary recipient fails UNSUPPORTED_POOL
 *   (detail UNSUPPORTED_ROUTE): omit `funding` for an ordinary payment.
 * - `funding: 'bonsai'` spends the account's discovered Bonsai coins to an Ironwood
 *   receiver, or with consent to a Bonsai (`allowBonsaiRecipient`) or legacy transparent
 *   (`allowTransparentRecipient`) receiver.
 * A missing consent fails INVALID_ARGUMENT with detail RECIPIENT_CONSENT_REQUIRED.
 */
export interface PqSendIntent {
  readonly accountId: AccountId;
  readonly to: string;
  readonly amount: bigint | 'max'; // 'max' = everything selectable less the fee
  readonly funding: 'ironwood' | 'bonsai';
  readonly allowBonsaiRecipient?: boolean;
  readonly allowTransparentRecipient?: boolean;
  readonly idempotencyKey?: string;
  readonly maxFee?: bigint;
  readonly payments?: never;
  readonly memo?: never;
}
export type PqRoute = 'ironwood-bonsai' | 'bonsai-bonsai' | 'bonsai-ironwood' | 'bonsai-transparent';
/** The reviewed effects of a post-quantum payment, as Rust selected and reserved them (#459). */
export interface PqProposal {
  readonly [opaque]: 'wallet-pq-proposal';
  readonly kind: 'pq';
  readonly operationId: string;
  readonly accountIds: NonEmpty<AccountId>;
  readonly revision: string;
  readonly reviewCommitment: string;
  /** Binds the exported request, its signature and import to this review. */
  readonly proposalId: string;
  readonly route: PqRoute;
  readonly funding: 'ironwood' | 'bonsai';
  /** The receiver Rust selected from the full address; transparent ones are publicly visible. */
  readonly recipient: {
    readonly address: string;
    readonly receiver: 'bonsai' | 'transparent' | 'ironwood';
    readonly visibility: 'transparent' | 'shielded';
  };
  readonly recipientValue: bigint;
  readonly totalFee: bigint;
  /** Bonsai-funded change returns to a Bonsai key the payment spends from. */
  readonly change: { readonly pool: 'ironwood' | 'bonsai'; readonly amount: bigint };
  readonly transactionVersion: number;
  readonly pcztVersion: number;
  readonly targetHeight: number;
  readonly expiryHeight: number;
  readonly lockExpiryHeight: number;
}
/** A Bonsai-funded payment's local signer: the account's phrase, for this call only. */
export interface BonsaiPhraseSigner {
  readonly mnemonic: SecretInput;
  readonly passphrase?: SecretInput; // omitted = empty BIP39 passphrase
}
/** A Bonsai-funded request exported for an external signer (PCZT v3). */
export interface PqPcztExchange {
  readonly operationId: string;
  readonly bytes: Uint8Array;
  /** Txids whose outputs the payment spends; the wallet retains them as evidence. */
  readonly funding: readonly TxId[];
  readonly transactionVersion: number;
  readonly pcztVersion: number;
}
/** A verified, stored PQ signature; broadcast it with `wallet.broadcast({ operationId })`. */
export interface PqSigned { readonly operationId: string; readonly txid: TxId; readonly exactBytesSha256: string }
/** PQ facts of a payment operation, alongside the shared PaymentState (#459). */
export interface PqOperationFacts {
  readonly route: PqRoute;
  readonly funding: 'ironwood' | 'bonsai' | 'unknown';
  /** none = never left the wallet; external = handed to an external signer; unknown = pre-journal. */
  readonly exposure: 'none' | 'external' | 'unknown';
  /** A backfilled request nobody reviewed: it can be cancelled, never authorized. */
  readonly restricted: boolean;
  readonly routeKnown: boolean;
  readonly expired: boolean;
  readonly recoverable: boolean;
}
export interface ShieldIntent {
  readonly accountId: AccountId;
  readonly fromAddresses?: readonly string[]; // omitted = eligible owned transparent addresses
  readonly toPool?: ShieldedPool; // omitted = configured changePool
  readonly threshold?: bigint; // omitted = configured shieldingThreshold
  readonly idempotencyKey?: string;
  readonly maxFee?: bigint; // omitted = no application fee ceiling; standard fee still applies
}
export interface ExecuteOptions extends Op { readonly signer?: Signer } // omitted = verified attached authority
/** Per-call public discovery consent for the single Bonsai funding account, before the first attempt. */
export interface SubmissionOptions extends Op {
  readonly bonsai?: BonsaiSyncOptions;
}
/**
 * Signing a PQ payment locally (#459). Ironwood funding: `signer` (or the attached one)
 * must be a memory signer; its spending key signs in Rust. Other signers fail
 * METHOD_NOT_SUPPORTED (detail EXTERNAL_SIGNING_UNSUPPORTED) before anything is disclosed.
 * Bonsai funding: `bonsaiSigner` signs with the phrase, or sign externally with
 * `pczt.export` / `pczt.import` and then `broadcast`.
 */
export interface PqExecuteOptions extends ExecuteOptions, SubmissionOptions {
  readonly bonsaiSigner?: BonsaiPhraseSigner;
}
export interface ReviewedInput {
  readonly accountId: AccountId;
  readonly pool: Pool;
  readonly source: { readonly kind: 'output'; readonly txid: TxId; readonly outputIndex: number }
    | { readonly kind: 'prior-step'; readonly stepIndex: number; readonly outputIndex: number };
  readonly value: bigint;
}
export interface ReviewedOutput {
  readonly accountId: AccountId | null;
  readonly pool: Pool;
  readonly address: string;
  readonly amount: bigint;
  readonly memo: MemoInput | null;
  readonly kind: 'payment' | 'change' | 'step-funding';
}
/** Recipient intent is exact; native construction may choose wallet-owned internal addresses later. */
export type ProposedOutput = Omit<ReviewedOutput, 'kind' | 'address'> & (
  | { readonly kind: 'payment'; readonly address: string }
  | { readonly kind: 'change' | 'step-funding'; readonly address: string | null }
);
export interface Proposal {
  readonly [opaque]: 'wallet-proposal';
  readonly operationId: string;
  readonly proposalId: string;
  readonly accountIds: NonEmpty<AccountId>; // durable wrapper metadata; not a native Proposal getter
  readonly context: ConsensusContext;
  readonly revision: string;
  readonly reviewCommitment: string;
  readonly totalFee: bigint;
  readonly lockExpiryHeight: number;
  readonly steps: NonEmpty<{
    readonly index: number;
    readonly dependsOn: readonly number[];
    readonly transactionVersion: number;
    readonly expiryHeight: number; // zero = disabled
    readonly inputs: readonly ReviewedInput[];
    readonly outputs: readonly ProposedOutput[];
    readonly fee: bigint;
  }>;
}
export interface PcztArtifact {
  readonly [opaque]: 'wallet-pczt';
  readonly outputs: readonly ReviewedOutput[]; // exact native-built outputs, available before external signing
  readonly operationId: string;
  readonly artifactId: string;
  readonly accountIds: NonEmpty<AccountId>;
  readonly proofsComplete: boolean;
  readonly authorizationComplete: boolean;
}
export interface PcztExchange { readonly operationId: string; readonly artifactId: string; readonly bytes: Uint8Array }
export interface WalletPcztApi {
  /** Single-step only; retain full copy, export minimum signer view. No approval by serialization. */

  export(
    args: ({ proposal: Proposal; pczt?: never } | { pczt: PcztArtifact; proposal?: never }) & Op
  ): Promise<PcztExchange>;
  /** Parse, check association/effects/signatures, combine retained full copy, persist new artifact.
   * Partial authorization is allowed. Unknown operation is never enrolled implicitly.
   */

  import(args: { operationId: string; bytes: Uint8Array; kind?: never } & Op): Promise<PcztArtifact>;
  /** A Bonsai-funded PQ operation's exported request (#459): Ironwood-funded ones fail
   * METHOD_NOT_SUPPORTED (detail EXTERNAL_SIGNING_UNSUPPORTED) before disclosure.
   * Records the exposure before it returns. */
  export(args: { proposal: PqProposal } & Op): Promise<PqPcztExchange>;
  /** An external signer's PCZT v3 reply; combined with the saved request, verified and stored.
   * Replaying the same reply returns the stored result. */
  import(args: { operationId: string; bytes: Uint8Array; kind: 'pq' } & Op): Promise<PqSigned>;

}
export interface PcztHandle extends Disposable { readonly [opaque]: 'standalone-pczt' }
export interface PcztInspection {
  readonly pcztVersion: number;
  readonly transactionVersion: number;
  readonly context: ConsensusContext;
  readonly pools: readonly Pool[];
  readonly proofsComplete: boolean;
  readonly authorizationComplete: boolean;
}
export interface PcztApi {
  parse(args: { bytes: Uint8Array; context: ConsensusContext; maxBytes: number } & Op): Promise<PcztHandle>;
  serialize(args: { pczt: PcztHandle } & Op): Promise<Uint8Array>;
  inspect(args: { pczt: PcztHandle } & Op): Promise<PcztInspection>;
  combine(args: { pczts: NonEmpty<PcztHandle> } & Op): Promise<PcztHandle>;
  redact(args: { pczt: PcztHandle; profile: string } & Op): Promise<PcztHandle>; // versioned qualified profile only
}

export interface SubmissionAttempt {
  readonly attemptId: string;
  readonly outcome: 'started' | 'acknowledged' | 'rejected' | 'unknown';
  readonly sourceId: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly diagnosticCode: string | null;
}
export interface PaymentState {

  readonly operationId: string;

  /** Present for a post-quantum (v7) operation (#459). */
  readonly pq?: PqOperationFacts;

  readonly revision: string;

  readonly accountIds: NonEmpty<AccountId>;

  readonly durability: 'durable' | 'ephemeral';
  /** The wallet's input locks for this operation lapse once the chain tip reaches this height.
   * A step that was signed but never mined also keeps its inputs spent until the tip reaches
   * its `expiry.height`, so the inputs are spendable again from the larger of the two heights.
   * Abandoned operations have already released their locks.
   */
  readonly lockExpiryHeight: number;
  /** Journal presentation, NOT a linear proof/authorization pipeline. */

  readonly phase: 'proposed'
    | 'awaitingAuthorization'
    | 'building'
    | 'ready'
    | 'observing'
    | 'needsAttention'
    | 'complete'
    | 'abandoned';

  readonly missing: readonly ('proposal' | 'artifact' | 'authority' | 'provingMaterial' | 'finalizedBytes')[];

  readonly steps: readonly {
    readonly index: number;
    readonly dependsOn: readonly number[];
    readonly txid: TxId | null;
    readonly exactBytesSha256: string | null;
    readonly attempts: readonly SubmissionAttempt[];
    readonly inclusion: Inclusion | null;
    readonly observation: TransactionObservation | null;
    readonly expiry: {
      readonly height: number | null;
      readonly reached: boolean | null;
      readonly confirmedUnminedAt: number | null;
    };
    readonly blockedBy: readonly number[];
    /** Automatic retry of this step's stored bytes (#455); null before any policy or start.
     * Deferred while `nextEligibleAt` is in the future or `automaticAttempts` reached
     * `maxAttempts`; see operations.md. */
    readonly retry: {
      readonly automaticAttempts: number;
      readonly maxAttempts: number | null;
      readonly nextEligibleAt: string | null;
    } | null;
  }[];

}
export interface PaymentConfirmation {
  readonly operationId: string;
  readonly transactions: NonEmpty<ConfirmedTransaction>;
  readonly snapshot: PaymentState;
}
export interface PendingPayment {
  readonly operationId: string;
  snapshot(): Promise<PaymentState>; // local, no network
  events(args?: Op): AsyncIterable<PaymentState>;
  /** Explicit submission consent; reconcile then dispatch immutable bytes, parents first.
   * Records consent provenance for policy-approved later exact-byte retry; operations.md. */
  broadcast(args?: SubmissionOptions): Promise<PaymentState>;
  /** All required steps must have checked inclusion; reorg normally continues observation.
   * Timeout/abort retains latest state, never cancels a transaction or releases locks.
   */
  wait(args?: WaitOptions): Promise<PaymentConfirmation>;
}
export interface PageArgs {
  readonly cursor?: string; // omitted = first page
  readonly limit?: number; // default 50, maximum 200, positive integer
}
export interface OperationsApi {
  /** Atomically retire an unbuilt proposal and release only its input locks.
   * Local/offline and idempotent; any retained artifact or finalized transaction rejects,
   * except work that can never mine (#455): one lapsed past every step's expiry by the
   * rewind window on the wallet's own chain, or an unsent PCZT built under a previous
   * built-in preset for a height its successor makes NU8, which also needs
   * `confirmNoExternalSignature: true`. Retained bytes and attempts are kept.
   * The retained operation and idempotency key cannot be reused to execute a spend.
   */
  abandon(args: { operationId: string } & Op): Promise<PaymentState>;
  /** A PQ operation (#459): the engine releases its reservation. A request that was
   * exported (or predates the journal) may carry an external signature, so it needs
   * `confirmNoExternalSignature: true` (else INVALID_ARGUMENT, detail CONFIRMATION_REQUIRED).
   * A signed PQ payment cannot be abandoned (ALREADY_SIGNED). */
  abandon(args: { operationId: string; confirmNoExternalSignature?: boolean } & Op): Promise<PaymentState>;
  /** Wallet-wide if accountId omitted; never selects a spending account. */
  list(args?: PageArgs & Op & { accountId?: AccountId }): Promise<OperationPage>;
  get(args: { operationId: string } & Op): Promise<PaymentState | null>;
  /** Rehydrate behavior only; no propose/sign/broadcast or implicit signer prompt. */
  resume(args: { operationId: string } & Op): Promise<PendingPayment>;
  /**
   * The reviewed proposal of a PQ operation, rebuilt from the wallet's committed review (#459).
   * ROLE_PRECONDITION when the operation has none (restricted, or predates this version).
   */
  proposal(args: { operationId: string } & Op): Promise<PqProposal>;
  /**
   * A later recovery pass (#455), as at open: local reconciliation, then under an online
   * policy one observation pass bounded by `timeoutMs`, with policy-limited retry of
   * previously dispatched exact bytes when `rebroadcast` is configured. Call it after
   * reconnecting or when a deferred retry is due (`steps[].retry.nextEligibleAt`).
   * Concurrent calls share one pass. Never first-dispatches, rebuilds or re-signs.
   */
  recover(args?: Op): Promise<RecoveryReport>;
  /**
   * The latest stored signing artifact of an ordinary operation (#455), so a reopened wallet
   * can resume an external signing handoff: pass it to `pczt.export({ pczt })`, then
   * `pczt.import`. It reflects every reply imported so far. Local; never builds, proves or
   * signs. ROLE_PRECONDITION when nothing was built; a PQ operation uses `proposal`.
   */
  artifact(args: { operationId: string } & Op): Promise<PcztArtifact>;
}
export interface OperationPage {
  readonly items: readonly PaymentState[];
  readonly nextCursor: string | null;
  readonly revision: string;
}

export interface ScanState {
  readonly revision: string; // opaque epoch + sequence, never height/rowid/user_version
  readonly tipHeight: number | null;
  readonly fullyScannedHeight: number | null;
  readonly maxScannedHeight: number | null;
  readonly scanComplete: boolean | null;
}
export interface BalanceBuckets {
  readonly total: bigint;
  readonly spendable: bigint;
  readonly locked: bigint;
  readonly changePendingConfirmation: bigint;
  readonly pendingSpendability: bigint;
  readonly uneconomic: bigint;
}
export interface WalletBalance {
  readonly accountId: AccountId;
  readonly scan: ScanState;
  /** Present only when requested with `bonsai: true` (#459); a local read, no server request.
   * Absent or `coverage: 'incomplete'` means unknown, never zero. Spendable only with `funding: 'bonsai'`. */
  readonly bonsai?: BonsaiBalanceCoverage;
  /** `null`: accounting unavailable, not zero. Excludes Bonsai funds. */
  readonly amounts: null | {
    /** Every pool held, including funds no send can use: holdings, not a spendable figure.
     * Excludes uneconomic value; `observedTotal` includes it. Per-pool `spendable` amounts are
     * not additive: from NU8 one payment uses Sapling alone or Ironwood plus regular
     * transparent, and a Sapling receiver only Sapling (ZIP 219); see queries.md. */
    readonly total: bigint;
    readonly uneconomic: bigint;
    readonly observedTotal: bigint;
    readonly transparent: { readonly regular: BalanceBuckets; readonly coinbase: BalanceBuckets };
    readonly sapling: BalanceBuckets;
    readonly ironwood: BalanceBuckets;
    /**
     * Legacy Orchard funds, which the SDK cannot spend. For every account, spending or
     * view-only, their `spendable` and `locked` are 0 and the value is in `pendingSpendability`.
     */
    readonly unsupportedLegacy: null | { readonly kind: 'legacyOrchard'; readonly balance: BalanceBuckets };
  };
}
export type Memo = { readonly kind: 'unknown' | 'empty' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary'; readonly bytes: Uint8Array };
export interface HistoryEntry {
  readonly accountId: AccountId;
  readonly txid: TxId;
  readonly balanceDelta: bigint; // signed, account-relative; sign alone is not direction
  readonly totalReceived: bigint;
  readonly totalSpent: bigint;
  readonly fee: bigint | null; // transaction-wide: never sum across accounts
  readonly minedHeight: number | null;
  readonly transactionIndex: number | null;
  readonly blockTime: number | null;
  readonly expiryHeight: number | null;
  readonly expiredAtMaxScannedHeight: boolean | null; // SQL classification, not consensus proof
  readonly isShielding: boolean | null;
  readonly poolCrossing: boolean | null;
  readonly pools: readonly Pool[];
  readonly unsupportedLegacy: 'legacyOrchard' | null;
}
export interface HistoryPage {
  readonly items: readonly HistoryEntry[];
  readonly nextCursor: string | null;
  readonly scan: ScanState;
  readonly historyComplete: 'unknown';
  /** Only with `getHistory({ bonsai: true })`, on the first page (#459). */
  readonly bonsai?: BonsaiHistoryCoverage;
}
/**
 * Bonsai value movements per transaction, from the stored discovery (never a query). Kept
 * apart from `items`, whose amounts never include Bonsai value, so nothing is counted twice:
 * a transaction in both (an Ironwood -> Bonsai send to yourself, or a Bonsai spend with
 * Ironwood change) is marked `inOrdinaryHistory`, checked against every ordinary page.
 */
export interface BonsaiHistoryEntry {
  readonly txid: TxId;
  readonly pool: 'bonsai';
  readonly received: bigint;
  readonly spent: bigint;
  /** Height of the receipt; null for a spend-only entry (not recorded by discovery). */
  readonly minedHeight: number | null;
  readonly inOrdinaryHistory: boolean;
}
/**
 * A post-quantum payment this wallet made, from its journal (#459). Mined height and the
 * confirmed value and fee are not recorded for PQ transactions: use `operations.get` for
 * inclusion, and `items` for the Ironwood side of a payment.
 */
export interface PqSentEntry {
  readonly operationId: string;
  readonly txid: TxId | null;
  readonly phase: PaymentState['phase'];
  readonly route: PqRoute;
  readonly funding: 'ironwood' | 'bonsai';
  /** Null for an operation backfilled from an earlier version (no reviewed recipient). */
  readonly recipient: PqProposal['recipient'] | null;
  readonly recipientValue: bigint | null;
  readonly totalFee: bigint | null;
  readonly inOrdinaryHistory: boolean;
}
interface BonsaiHistorySent {
  readonly sent: readonly PqSentEntry[];
  /** True when reading stopped at the newest 1000 journal operations (ordinary and PQ):
   * conservative, older operations may or may not exist (#455). */
  readonly sentTruncated: boolean;
}
export type BonsaiHistoryCoverage
  = | ({ readonly coverage: 'complete'; readonly items: readonly BonsaiHistoryEntry[] } & BonsaiHistorySent)
    | ({ readonly coverage: 'incomplete' } & BonsaiHistorySent);
export type ObservedPool = Pool | 'legacyOrchard'; // historical data only; never selection/routing
export interface TransactionOutput {
  readonly txid: TxId;
  readonly pool: ObservedPool;
  readonly outputIndex: number;
  readonly value: bigint | null;
  readonly address: string | null;
  readonly addressSource: 'recorded' | 'recovered' | 'unknown';
  readonly memo: Memo;
  readonly isChange: boolean | null;
  readonly changeClassification: 'recorded' | 'heuristic' | 'unknown';
  readonly receivingAccountIds: readonly AccountId[]; // receipt projection explicitly filters accounts
  readonly sendingAccountIds: readonly AccountId[];
}
export interface WalletTransaction {
  readonly txid: TxId;
  readonly raw: Uint8Array | null; // known but not enhanced is different from absent record
  readonly accounts: readonly HistoryEntry[];
  readonly outputs: readonly TransactionOutput[]; // deduplicated by pool/index
  readonly scan: ScanState;
}
export type SpendState = 'unspent' | 'pendingSpend' | 'spent' | 'unknown';
export interface InventoryFilter {
  readonly spendState?: SpendState; // omitted = all known states, including spent/unknown
  readonly locked?: boolean; // omitted = all, including unknown lock state
  readonly uneconomic?: boolean; // omitted = all, including unknown classification
}
export interface InventoryState {
  readonly accountId: AccountId;
  readonly value: bigint;
  readonly minedHeight: number | null;
  readonly coinbase: boolean | null;
  readonly lock: null | { readonly operationId: string | null; readonly expiresAtHeight: number | null };
  readonly lockKnown: boolean;
  readonly spendState: SpendState;
  readonly spendingTxid: TxId | null;
  readonly uneconomic: boolean | null;
  readonly eligibility: 'unknown'; // until complete Rust classifier is validated
}
export interface WalletNote extends InventoryState {
  readonly txid: TxId; readonly pool: ShieldedPool; readonly outputIndex: number;
}
export interface WalletUtxo extends InventoryState {
  readonly txid: TxId; readonly outputIndex: number; readonly address: string | null;
}
export interface NotePage {
  readonly items: readonly WalletNote[];
  readonly nextCursor: string | null;
  readonly scan: ScanState;
  readonly unsupportedLegacyRowsOmitted: boolean;
}
export interface UtxoPage {
  readonly items: readonly WalletUtxo[];
  readonly nextCursor: string | null;
  readonly scan: ScanState;
  readonly unsupportedLegacyRowsOmitted: boolean;
}
export interface SyncStatus {
  readonly activity: 'idle' | 'running' | 'stopped' | 'failed';
  readonly scan: ScanState;
  readonly target: ChainPoint | null;
  readonly targetReached: boolean;
  readonly enhancement: { readonly actionable: number; readonly delayed: number };
  readonly workEstimate: null | {
    readonly completed: bigint;
    readonly total: bigint | null;
    readonly scope: 'backend-sapling-orchard-only'; // excludes Ironwood, not overall percentage
  };
  readonly lastError: ErrorInfo | null;
  /** Present only when `sync` was asked for Bonsai discovery (#459). */
  readonly bonsai?: readonly BonsaiCoverage[];
}
/**
 * Explicit Bonsai discovery in `sync` (#459). It queries the light server's PQ receiver
 * index about the account's Bonsai receivers, which reveals them to that server: so it
 * runs only for the listed accounts and only with `discovery: 'public'`. Never automatic.
 */
export interface BonsaiSyncOptions {
  readonly accounts: NonEmpty<AccountId>;
  readonly discovery: 'public';
}
/** One account's Bonsai discovery outcome. Missing coverage is never reported as zero. */
export type BonsaiCoverage
  = | { readonly accountId: AccountId; readonly status: 'complete'; readonly balance: BonsaiBalance }
  /** Keys `start..end` must be provisioned first: call `bonsai.provision` with the phrase. */
    | { readonly accountId: AccountId;
      readonly status: 'provision-required';
      readonly start: number;
      readonly end: number; };
/** Bonsai funds in `getBalance` (#459). Not included in `amounts.total`. */
export type BonsaiBalanceCoverage
  = | ({ readonly coverage: 'complete' } & BonsaiBalance)
  /** No completed discovery at the current state (never synced, provisioning or rewound). */
    | { readonly coverage: 'incomplete' };
export interface WalletClient {

  readonly recovery: RecoveryReport; // startup-only summary; current state is in operations

  readonly network: Network;

  readonly accounts: AccountsApi;

  readonly addresses: WalletAddressesApi;

  readonly bonsai: WalletBonsaiApi;

  readonly pczt: WalletPcztApi;

  readonly operations: OperationsApi;
  /** Creation/storage + initial ordered attempt pass, NOT mining. Durable storage
   * commits operation/finalized bytes before dispatch; explicit memory storage
   * reports `ephemeral` and cannot promise restart recovery. Local execution is
   * fused and supports backend multi-step dependencies. Custom authority uses
   * single-step PCZT; reject multi-step before disclosure, retaining operation ID.
   * Supplied proposal executes EXACTLY that plan; never reselect/reprice/reprove on retry.
   * Submission grants recorded consent bound to exact bytes/route; later startup
   * retries additionally require explicit RecoveryPolicy opt-in (operations.md).
   */

  send(
    args: (SendIntent
      | {
        proposal: Proposal;
        accountId?: never;
        to?: never;
        amount?: never;
        payments?: never;
      })
      & ExecuteOptions
  ): Promise<PendingPayment>;
  /** A post-quantum payment (#459): propose (unless supplied), sign locally, then the
   * shared submission journal. Never re-signs a signed operation. */
  send(args: (PqSendIntent | { proposal: PqProposal }) & PqExecuteOptions): Promise<PendingPayment>;

  shield(args: ShieldIntent & ExecuteOptions): Promise<PendingPayment>;

  propose(args: (SendIntent | ({ kind: 'shield' } & ShieldIntent)) & Op): Promise<Proposal>;
  /** Reserves inputs for a post-quantum payment and records its operation (#459). */
  propose(args: PqSendIntent & Op): Promise<PqProposal>;
  /** The next four methods are PCZT roles only, not resumable local build stages. */

  build(args: { proposal: Proposal } & Op): Promise<PcztArtifact>;

  prove(args: { pczt: PcztArtifact } & Op): Promise<PcztArtifact>;

  sign(args: { pczt: PcztArtifact } & ExecuteOptions): Promise<PcztArtifact>;

  finalize(args: { pczt: PcztArtifact } & Op): Promise<PendingPayment>; // verify/store/outbox, no network
  /** Explicit submission consent for this operation; exact-byte/route binding as pending.broadcast. */

  broadcast(args: { operationId: string } & SubmissionOptions): Promise<PaymentState>;

  getBalance(args: { accountId: AccountId; bonsai?: boolean } & Op): Promise<WalletBalance>;

  getHistory(args: { accountId: AccountId; bonsai?: boolean } & PageArgs & Op): Promise<HistoryPage>;

  getTransaction(args: { txid: TxId } & Op): Promise<WalletTransaction | null>; // wallet-wide

  listNotes(args: { accountId: AccountId; pool?: ShieldedPool } & InventoryFilter & PageArgs & Op): Promise<NotePage>;

  listUtxos(args: { accountId: AccountId } & InventoryFilter & PageArgs & Op): Promise<UtxoPage>;
  /** Captures finite verified target if omitted; required fetch failure rejects with progress.
   * Cancellation returns stopped status at a safe commit boundary. Target pinning
   * unsupported by source fails explicitly; enhancement pass is part of completion.
   */

  sync(args?: { target?: ChainPoint; bonsai?: BonsaiSyncOptions } & Op): Promise<SyncStatus>;

  watchSync(args?: Op): AsyncIterable<SyncStatus>; // shared continuous runner; plain status records

  getSyncStatus(args?: Op): Promise<SyncStatus>; // local read only

  /**
   * A transaction's chain status over Status PIR, without revealing the txid to the
   * server. Needs `pir.status` in the wallet options and a synced wallet: the server's
   * anchor must be a block the wallet scanned. `earliestInclusion`/`requiredThrough`
   * bound which heights an answer must cover.
   */
  privateStatus(
    args: { txid: TxId; earliestInclusion?: number; requiredThrough?: number } & Op,
  ): Promise<PrivateStatus>;

  /**
   * One Receiver PIR round for `accountId`: enables recovery for the account (it stays on),
   * then looks up payments sent to its one-time Ironwood receivers without telling the
   * server which receivers are the wallet's. Found payments wait for ordinary sync to admit
   * them (`awaitingAdmission`). Needs `pir.receiver` in the wallet options.
   */
  recoverReceivers(args: { accountId: string } & Op): Promise<ReceiverRecovery>;

  /**
   * Discards the wallet's blocks above `height`, after a chain rollback you know of (for
   * example a test harness's `rollback`). Syncs rewind on their own when a block hash
   * changes, but cannot tell a rolled-back tip from a lagging source. Fails with a
   * retryable STORAGE_BUSY while a sync runs, and RECOVERY_REQUIRED when the wallet holds
   * no block at `height`. The next sync rescans from there.
   */
  rewind(args: { height: number } & Op): Promise<SyncStatus>;

  close(): Promise<void>; // idempotent; flush, detach, invalidate; injected resources remain caller-owned

}

/** INVALID_AUTHORIZATION and REVIEW_MISMATCH are reserved for compatibility;
 * the bundled runtime does not currently emit them. */
export type ErrorCode = 'INVALID_ARGUMENT' | 'INVALID_MNEMONIC' | 'ENTROPY_UNAVAILABLE'
  | 'NETWORK_MISMATCH' | 'PROTOCOL_MISMATCH' | 'METHOD_NOT_SUPPORTED' | 'UNSUPPORTED_POOL'
  | 'UNSUPPORTED_VERSION' | 'TRANSPORT_ERROR' | 'OBSERVATION_UNAVAILABLE' | 'TARGET_PINNING_UNSUPPORTED'
  | 'ACCOUNT_NOT_FOUND' | 'ACCOUNT_KEY_MISMATCH' | 'ACCOUNT_COLLISION' | 'ACCOUNT_BUSY'
  | 'FULL_VIEWING_KEY_REQUIRED' | 'INCOMING_ONLY_WALLET_UNSUPPORTED' | 'RECOVERY_REQUIRED'
  | 'RECEIVER_UNAVAILABLE' | 'INVALID_DIVERSIFIER' | 'DIVERSIFIER_EXHAUSTED' | 'ADDRESS_SEARCH_LIMIT'
  | 'ADDRESS_ALREADY_EXPOSED' | 'DISCOVERY_RANGE_UNSAFE' | 'SIGNER_REQUIRED'
  | 'SIGNER_CAPABILITY_MISMATCH' | 'SIGNER_REJECTED' | 'INVALID_AUTHORIZATION'
  | 'SYNC_REQUIRED' | 'INSUFFICIENT_FUNDS' | 'NOTHING_TO_SHIELD' | 'FEE_LIMIT_EXCEEDED'
  | 'STALE_PROPOSAL' | 'INPUT_LOCKED' | 'IDEMPOTENCY_CONFLICT' | 'PCZT_MULTI_STEP_UNSUPPORTED'
  | 'INVALID_PCZT' | 'PCZT_ASSOCIATION_MISMATCH' | 'REVIEW_MISMATCH' | 'ROLE_PRECONDITION'
  | 'PROVING_MATERIAL_REQUIRED' | 'ASSET_UNAVAILABLE' | 'ASSET_INTEGRITY' | 'PROOF_FAILED'
  | 'BONSAI_SEND_REQUIRED' | 'NOT_FOUND' | 'ALREADY_SIGNED' | 'INPUT_UNAVAILABLE' | 'SIGNATURE_INVALID'
  | 'CHANGE_UNAVAILABLE' | 'SIGNER_MISMATCH'
  | 'NOT_FINALIZED' | 'OPERATION_NOT_FOUND' | 'PAYMENT_BLOCKED' | 'TRANSACTION_EXPIRED'
  | 'SUBMISSION_REJECTED' | 'SUBMISSION_UNKNOWN' | 'CURSOR_STALE' | 'STORAGE_ERROR'
  | 'STORAGE_BUSY' | 'STORAGE_QUOTA' | 'STORAGE_KEY_MISMATCH' | 'MIGRATION_REQUIRED' | 'RUNTIME_UNAVAILABLE'
  | 'WORKER_CRASHED' | 'RESOURCE_LIMIT' | 'STALE_HANDLE' | 'WRONG_INSTANCE' | 'CLOSED'
  | 'TIMEOUT' | 'ABORTED';
export interface ErrorInfo {
  readonly code: ErrorCode;
  readonly stage: 'validation' | 'transport' | 'storage' | 'runtime' | 'account' | 'address'
    | 'query' | 'sync' | 'proposal' | 'authorization' | 'proving' | 'finalization' | 'submission' | 'observation';
  readonly retryable: boolean; // never permission to repeat a spend or device prompt
  readonly recovery: 'correct-input' | 'configure' | 'sync' | 'reattach-signer' | 'review-new-proposal'
    | 'resume-operation' | 'reconcile-exact-bytes' | 'reopen' | 'restore' | 'none';
  readonly message: string; // sanitized, no raw foreign cause/payload/endpoint
  /** The runtime's own failure tag when `code` groups several causes, such as SCAN_FAILED
   * or CHAIN_MISMATCH under PROTOCOL_MISMATCH. A fixed vocabulary; never foreign text. */
  readonly detail?: string;
}
export interface ZcashError extends Error, ErrorInfo {
  readonly message: string; // reconcile Error.message with the readonly diagnostic contract
  readonly operationId?: string; // present only if allocated
  readonly paymentState?: PaymentState; // latest partial result, sensitive; never auto-log
  readonly syncStatus?: SyncStatus;
  readonly observation?: TransactionObservation;
}
