# Changelog

## 2.0.1 — 2026-12-14

All 12 packages share version 2.0.1 (the native runtime is `1.4.0-zcashjs-2.0.1`). Install
matching versions of every `@zcashlabs` package you use.

### Mainnet NU8 (#482)
- **NU8 activates on mainnet at height 3685000** (branch ID `0x42e13092`), matching Zakura
  v1.10.0. The built-in mainnet preset now carries `Nu8: 3685000`; at height 3684999 the
  next transaction is still NU7 (`0x77190ad9`). `getConsensusContext`, the WASM engine and
  the native runtime agree on both sides of the boundary, and the light-client handshake
  refuses a server whose branch ID, chain name, Sapling height or genesis disagree.
- **Every mainnet wallet must move to 2.0.1 before activation**, ordinary Ironwood ones
  included: 2.0.0 builds NU7 transactions, which nodes refuse from height 3685000.
- **Both earlier mainnet presets rebind directly** to the scheduled preset on first open:
  the `zcash-js-network/2` preset and the 2.0.0 `/3` preset with `Nu8: null`. Account
  birthdays are rewritten with it, and IDs, reviews, consent, signed bytes, attempts and
  reservations are kept. The rebind refuses an unused proposal, signed bytes with a zero
  expiry height, unfinished work for a target at or above 3685000, and a wallet with
  old-rule blocks at or above activation. Signed bytes that expire before activation stay
  submittable while the next block is NU7; they are never signed again, and bytes whose
  window crosses activation are never dispatched. A rebound wallet opened with an earlier
  preset fails `NETWORK_MISMATCH`, so back up a wallet directory first if you may need to
  downgrade.
- **Offline abandonment from 2.0.0 mainnet wallets**: an unsigned or exported operation
  built for the NU8 boundary can be retired with `confirmNoExternalSignature: true`,
  without a network, before the rebind.
- **Keyed retries survive successive rebinds**: `propose` with an `idempotencyKey` used
  under either earlier preset returns the original operation and review, and a changed
  request still fails `IDEMPOTENCY_CONFLICT`.
- **Pre-upgrade operations keep their review and consent, and are never extended**: an
  operation stored before the rebind keeps its `reviewCommitment` and reviewed branch, and
  its submission consent still authorizes recovery of its signed bytes through the same
  endpoint. Signing, proving, exporting, building, importing or finalizing its PCZT, and the
  native `send`, fail `STALE_PROPOSAL`, so retained pre-activation work never reaches a
  signer after the upgrade; it resolves when mined or lapsed. The record is a new optional
  table that only a rebind with stored operations creates.
- **Fees unchanged**: PQ quotes are the fees the signed v7 transactions state, priced by
  the pinned libraries' standard fee rule. Zakura v1.10.0 accepts each quoted route
  (see [Send and shield](docs/api/send-shield.md)). The Zcash library pins are unchanged
  (Common 7.0.0-alpha.8 at `c5019da0`, `zpq-blake2-160` 0.4.0-rc.2, wallet libraries
  `4ccc4a0f`); their transaction encoding, signature hash and txid match Common 7.0.0-rc.1
  and Bonsai 0.4.0-rc.3 apart from the mainnet NU8 height, which the preset supplies.

### Signed Bonsai spends (#481)
- A signed Bonsai → Bonsai or Bonsai → Ironwood step that native admission refuses with
  `SYNC_REQUIRED`, because the sender's discovery still covers an earlier block, can now be
  dispatched: pass `bonsai: { accounts: [senderId], discovery: 'public' }` to `send` or
  `broadcast` to permit one discovery pass for that funding account, after which the SDK
  repeats admission once. Without it the step stays ready, with its reservations and no
  attempt. See [Recover a signed Bonsai spend](docs/api/operations.md#recover-a-signed-bonsai-spend).

## 2.0.0 — 2026-12-14

All 12 packages share version 2.0.0:
`@zcashlabs/zcash.js`, `-sapling-params` (new), `-voting`, `-voting-engine` (new),
`-native`, `-native-android`, `-native-ios`, `-native-symbols`, `-native-voting` (new),
`-native-voting-android`, `-native-voting-ios` and `-native-voting-symbols`. Install
matching versions of every `@zcashlabs` package you use.

### Upgrading from 1.0.0-rc.x
- **NU8 is scheduled on testnet only.** Testnet activates NU8 at height 4726000; mainnet
  presets carry `Nu8: null` until NU8 is scheduled there. Payments involving Bonsai
  require NU8; ordinary Ironwood payments do not.
- **One-way storage upgrade.** The first open upgrades the wallet's operation storage and
  rebinds wallets stored under the previous built-in preset to the version-3 preset.
  Earlier versions then fail with `MIGRATION_REQUIRED`; back up a wallet directory first if
  you may need to downgrade. Custom network schedules still reject with `NETWORK_MISMATCH`.
  If a pending payment blocks the rebind, resolve it (mine, let it lapse, or
  `operations.abandon` with `confirmNoExternalSignature: true` for exported work).
- **Sapling parameters are no longer bundled.** They download on first use (Node caches
  them), or install `@zcashlabs/zcash.js-sapling-params` and pass
  `proving: packagedProving(saplingParams)`. Browsers must self-host them or use the package.
- **Voting engine moved.** Import `@zcashlabs/zcash.js-voting-engine/engine.wasm` instead of
  `@zcashlabs/zcash.js-voting/engine.wasm`; `createEngine` and `close()` return promises.
- **React Native voting apps** install `@zcashlabs/zcash.js-native-voting` instead of
  `-native` (never both); Metro needs `allowOptionalDependencies`.
- **Breaking for the deprecated `wallet.bonsai` shim:** `cancel` of an exported request
  needs `confirmNoExternalSignature: true`. Move to `propose`/`send` with `funding`.
- `METHOD_NOT_SUPPORTED` from the runtime now has `recovery: 'configure'`; Bonsai discovery
  on a viewing-key account fails `SIGNER_CAPABILITY_MISMATCH` (was `PROTOCOL_MISMATCH`).

### Payment recovery and confirmation (#455)
- `wait()` no longer fails a mined payment when the light server reports its inclusion
  before serving that block's tree state (gRPC `OUT_OF_RANGE`, "outside indexed
  coverage"): the observation stays pending and polling continues until its deadline.
  The status is still a non-retryable `TRANSPORT_ERROR` elsewhere.
- The NU8 preset rebind admits dormant pre-activation payment work: signed bytes for every
  step (each with a nonzero expiry height) and unfinished retained work (unsigned PCZT or
  partial signing) built for a height below activation. It resolves under the new preset
  by mining or lapse; bytes, attempts and reservations are kept. Signed bytes with expiry
  height 0 are not admitted, and an admitted unsigned PCZT with expiry 0 can only resolve
  by being mined.
- An identical keyed retry after a preset rebind finds its original operation instead of
  failing with an idempotency conflict; different intents still conflict.
- Creating a new seed's first account commits the account, its metadata and revision in
  one transaction; an interrupted creation leaves nothing and a retry creates exactly one
  account.
- Docs: retrying React Native reads that meet the module's own sync writes, and repeating a
  Bonsai walkthrough step after a transient failure.

### Ordinary payment restart parity (#455)
- `accounts.remove` no longer stays blocked forever by an ordinary payment that kept a
  signing artifact or signed bytes but never reached the chain: once the wallet's synced
  tip passes each unmined step's expiry by the 1000-block rewind window and its input
  locks lapse, the account can be removed.
- Configured `rebroadcast` now retries an eligible previously dispatched step at open: the
  persisted wall-clock schedule decides the first start in a session, instead of requiring
  `minIntervalMs` to elapse since open. `operations.recover()` runs a later bounded recovery
  pass (for example after an offline open), and `steps[].retry` shows each step's attempt
  count, limit and `nextEligibleAt`. Retries still only resend the stored exact bytes.
- `operations.artifact({ operationId })` returns an ordinary operation's latest stored
  PCZT artifact, so a reopened wallet can resume an external signing handoff with
  `pczt.export({ pczt })` (the ordinary counterpart of `operations.proposal`).
- A keyed `propose` whose retained proposal was never built and is from an older wallet
  revision rejects with `STALE_PROPOSAL` naming its `operationId`, instead of returning a
  proposal that can no longer be built; abandon it and propose under a new key.
- Docs: send-shield.md, operations.md and the `wallet.bonsai` shim comments now agree on
  cancellation (`operations.abandon`, `confirmNoExternalSignature`), `INTERRUPTED` attempts
  (never retried automatically), PQ rebroadcast of identical bytes, `operations.artifact`,
  and broadcast of signed Bonsai payments.

### Spendable balance per funding source (#455)
- The documented spendable calculation (`docs/api/queries.md`, walkthrough) no longer
  presents one summed figure: from NU8 `spendableBySource` reports policy funding from
  Sapling alone (also the only funding for a Sapling receiver, ZIP 219), policy funding from
  Ironwood plus regular transparent, `funding: 'ironwood'` and `funding: 'bonsai'`
  separately; they are alternatives, never added. Bonsai coverage that
  is absent or `'incomplete'` is `null` (unknown), never 0. Docs only; no API change.

### Restore, discovery and destination fixes (#455)
- A Bonsai payment to a unified address carrying an expiry height or time fails
  `INVALID_ADDRESS` before any coin is reserved, on the legacy `wallet.bonsai.propose`
  path as on `propose({ funding: 'bonsai' })`.
- Breaking for the deprecated shim: `wallet.bonsai.cancel` no longer confirms on the
  caller's behalf. Cancelling a request that left the wallet (every `wallet.bonsai.propose`
  exports one) needs `confirmNoExternalSignature: true`, else `INVALID_ARGUMENT` with detail
  `CONFIRMATION_REQUIRED`; an unexported draft cancels as before.
- Bonsai discovery (`bonsai.sync`, `bonsai.read`, `sync({ bonsai })`) checks the account
  first: an unknown account fails `ACCOUNT_NOT_FOUND` and a viewing-key account
  `SIGNER_CAPABILITY_MISMATCH`, where a viewing account used to fail `PROTOCOL_MISMATCH` and
  invalidate the runtime. Unreadable stored discovery state is `STORAGE_ERROR`; a server
  without the RPC is `METHOD_NOT_SUPPORTED`.
- `propose({ funding: 'bonsai' })` from an account without PQ keys fails
  `SIGNER_CAPABILITY_MISMATCH`, as discovery does, instead of `SYNC_REQUIRED`. A view-only
  account's `funding: 'ironwood'` proposal keeps answering `INSUFFICIENT_FUNDS`, the
  deliberate view-only convention for every spend.
- Every `METHOD_NOT_SUPPORTED` from the wallet runtime (a light server without PQ indexing,
  `EXTERNAL_SIGNING_UNSUPPORTED`) now has `recovery: 'configure'`, as the SDK's own
  refusals already did; it was `correct-input`.
- `wallet.bonsai.read` follows the same coverage as `getHistory({ bonsai: true })`: after a
  rewind it answers `{ balance: null, history: [] }` until discovery covers the tip again,
  instead of receipts whose mined height or spend came from replaced blocks.
- New `wallet.bonsai.provision({ accountId, mnemonic, passphrase? })` derives the PQ keys a
  `provision` discovery result asks for without issuing an address. A restored phrase now
  follows sync, provision, sync, then `addresses.bonsai`, with no step failing
  `SYNC_REQUIRED` after its keys were stored.

### One payment lifecycle for Bonsai and Ironwood (#459)
- `propose` and `send` take explicit `funding` (`'policy'`, `'ironwood'` or `'bonsai'`)
  with `allowBonsaiRecipient` / `allowTransparentRecipient`. Omitted or `'policy'` is the
  ordinary v6 payment, unchanged. PQ payments return a `PqProposal` and use the shared
  journal: `send`, `broadcast`, `operations.*`, `wait`, `events` and startup recovery.
- Signing: Ironwood funding with a memory signer (in Rust); Bonsai funding with
  `bonsaiSigner`, or externally through `pczt.export({ proposal })` and
  `pczt.import({ ..., kind: 'pq' })`. `operations.abandon` cancels a PQ operation and
  takes `confirmNoExternalSignature` for an exported request.
- `sync({ bonsai: { accounts, discovery: 'public' } })` runs Bonsai discovery for the named
  accounts only and reports coverage; `getBalance({ bonsai: true })` adds the stored Bonsai
  balance with `coverage`, never counted in `amounts.total`; `getHistory({ bonsai: true })`
  adds Bonsai movements per transaction on the first page, apart from `items`, and the
  account's PQ payments from the journal (`bonsai.sent`).
- `bonsai.sent` is newest first over the newest 1000 journal operations (it previously
  read the oldest 1000 and could omit the newest payments), and `inOrdinaryHistory`
  checks the account's whole ordinary history, not only the first page (#455).
- The shared binding facade admits `payment_list`'s `newestFirst`; `getHistory({ bonsai: true })`
  no longer fails `INVALID_ARGUMENT` before reaching the engine (#455).
- `operations.proposal({ operationId })` rebuilds a PQ operation's `PqProposal` from its
  stored review, so a reopened wallet can `send` it without an idempotency key.
- PQ export, signing and import are bound to the review (`PqProposal.proposalId`); a
  mismatched request or reply fails `PCZT_ASSOCIATION_MISMATCH`.
- New runtime tags reported in `detail`: `RECIPIENT_CONSENT_REQUIRED` and
  `CONFIRMATION_REQUIRED` (`INVALID_ARGUMENT`), `UNSUPPORTED_ROUTE` (`UNSUPPORTED_POOL`),
  `EXTERNAL_SIGNING_UNSUPPORTED` (`METHOD_NOT_SUPPORTED`), `FUNDING_EVIDENCE_REQUIRED`
  (`SYNC_REQUIRED`). Wrapped send failures now keep their `detail`.
- Deprecated: `wallet.bonsai.propose`, `sign`, `exportPczt`, `importPczt`, `cancel` and
  `broadcast`, now a shim over the journal whose `paymentId` is the operation id (see
  send-shield.md). `wallet.addresses.bonsai` is unchanged.

### Operation storage for Bonsai and Ironwood payments (#459)
- The first open by this version upgrades the wallet's operation storage in one
  transaction: proposals gain an operation kind (ordinary, or post-quantum with no
  ordinary plan), finalized transactions record whether their bytes are kept by the SDK
  or by the wallet engine, and a new table holds post-quantum payment details. Existing
  operations, intents, PCZTs, finalized bytes, submissions and attempts are kept byte
  for byte. The rebuild is one transaction with bounded memory: if it is interrupted,
  the operation tables keep their previous form and the next open upgrades them. The
  upgrade is one-way: earlier versions fail to open an upgraded wallet with
  `MIGRATION_REQUIRED`.
- A wallet stored under an older built-in preset is not rebound to its successor while
  an operation is still pending (neither abandoned nor mined in every step); it keeps
  failing with `NETWORK_MISMATCH` until each is resolved.
- Ordinary operation commands never read post-quantum operations: lists skip them,
  lookups report them as not found, and account removal treats them as pending.

### NU8 network schedule (#453)
- Network parameter documents gain version 3 (`zcash-js-network/3`), which adds `Nu8`
  after `Nu7`. Version-1 and version-2 documents parse unchanged, with identical bytes.
- Built-in presets are now version 3: testnet activates NU8 at 4726000; mainnet sets
  `Nu8: null` until NU8 is scheduled there.
- Wallets stored with the previous built-in mainnet or testnet preset reopen under the
  new preset through an explicit one-way rebind of the stored document. Custom schedules
  still reject with `NETWORK_MISMATCH`. Nothing is re-signed. A testnet wallet
  that already stored blocks at or above 4726000 is not rebound.
- The preset rebind now rewrites account birthdays recorded under the previous preset in
  the same transaction, so adding or importing accounts after the upgrade no longer fails
  `NETWORK_MISMATCH`; a birthday bound to any other document refuses the rebind. It is
  also refused, before any change and leaving the wallet usable under the previous preset,
  while any payment operation is neither abandoned nor mined (except finalized work whose
  settlement window reaches NU8 activation, below); an interrupted upgrade can
  be retried (#455). To recover, `operations.abandon` now also accepts work that can never
  mine: an ordinary transaction that expired unmined beyond the rewind window, and an
  unsent PCZT built for a height the new preset makes NU8 (with
  `confirmNoExternalSignature: true`). Retained bytes and attempts are kept. A finalized payment
  whose settlement window reaches NU8 activation no longer blocks the upgrade: it stays
  unresolved under the new preset until mined, lapsed or abandoned, and NU7 bytes at a
  height the new preset makes NU8 are never resubmitted.

Fixes from a fresh-eyes review of React Native and voting (#159).

### Sapling proving parameters (#275)
- The SDK package no longer includes the Sapling parameters (about 51 MB): its tarball
  goes from 60.5 MB to 9.4 MB (83.5 MB to 32.0 MB unpacked). A wallet downloads them the
  first time a Sapling proof needs them, from `https://download.z.cash/downloads/` (or
  `baseUrl`), checked against the pinned lengths and SHA-256s. On Node they are kept in
  `$XDG_CACHE_HOME/zcash.js/sapling-params` (else `~/.cache/zcash.js/sapling-params`) and
  an interrupted download resumes with a range request. Browsers must serve the files
  themselves or use the package below: `download.z.cash` allows no cross-origin reads.
- `downloadedProving({ directory, baseUrl, fetch })` sets where they are cached and
  downloaded from; omitting `proving` uses its defaults. `downloadProvingParameters` also
  works on Node.
- A new package, `@zcashlabs/zcash.js-sapling-params`, carries the two files and their
  SHA-256s (and `SHA256SUMS`) for offline and air-gapped wallets:
  `proving: packagedProving(saplingParams)`. The SDK refuses a package whose hashes are
  not its pins, and checks every load; browser bundlers emit the files as assets.
- `nativeProving` options passed to `createWalletClient` keep their directory: the
  options copy the wallet makes lost it, so a proof failed with `ASSET_UNAVAILABLE`.
- The WebAssembly build (about 26 MB unpacked) stays in the SDK package, which npm
  cannot split per platform; the React Native bundle never loads it, and its build
  now refuses one that embeds or references it.

### Voting (`@zcashlabs/zcash.js-voting`)
- The engine (`engine.wasm`, about 34 MB) moves to a new package,
  `@zcashlabs/zcash.js-voting-engine`, a dependency of `@zcashlabs/zcash.js-voting` at the
  same version, so installs are unchanged (#391). Only the Node and browser engine imports
  it: React Native resolves the voting package, and its `./engine` subpath, to modules that
  never do (`./engine` there rejects with `RUNTIME_UNAVAILABLE`), so React Native bundles
  carry no `engine.wasm`. If the engine package does not load, `createEngine` without
  `wasm` rejects with `ASSET_UNAVAILABLE`. The file is now exported as
  `@zcashlabs/zcash.js-voting-engine/engine.wasm`, its URL as `wasm`, replacing
  `@zcashlabs/zcash.js-voting/engine.wasm`. The engine package's `license` field names every
  license its third-party code carries; `@zcashlabs/zcash.js-voting` is MIT only, and both
  declare the SDK's `engines`.
- The bundled engine (`engine/engine.wasm`) was briefly exported as
  `@zcashlabs/zcash.js-voting/engine.wasm` before moving (above), and the package carries the third-party license
  notices. `npm pack` checks the engine build's receipt (voting variant, committed
  `bindings/` revision, SHA-256) and stops if it does not match (#144).
- `createEngine` returns a promise on Node and in browsers, and `close()` does too; one
  type declaration (`engine/index.d.ts`) serves every `moduleResolution` (#146). Bad
  options reject with `INVALID_ARGUMENT`, and a failed start stops the threads it
  started (#153). Calls on a closed engine fail with `CLOSED` (#150).
- The browser engine bundles with webpack 5 and Vite; it still needs a bundler and
  cross-origin isolation (#145).
- `hotkeySecret` (64 bytes) and `treeState` must be `Uint8Array`s; anything else fails
  with `INVALID_ARGUMENT` instead of silently becoming a different value (#149).
- `advance(roundId, { signal })` can be cancelled (`ABORTED`); `close()` stops running
  `advance()` calls (`CLOSED`) and waits for their drivers (#151).
- `round()` refetches the round, and concurrent fetches are shared (#147). The delegation
  `roundName` defaults to the round title (#148).
- Coded errors that name the field across `createVoting` and the round builder;
  `config` must be an absolute `http(s)` URL (#150). Host responses are size-bounded,
  hidden redirects are reported and request timers cleared (#152).
- Types for what the runtime returns: `QuiescenceKind`, `Eligibility`, `BundleLayout`,
  `PipelineInput`, `ProposalOption`, `RoundDescription` (#154).
- `proposeCommand` refuses values starting with `-` (#158).
- A round entry in the dynamic config that does not decode, or that no trusted key signed,
  is skipped instead of failing the whole config; `voting.skippedRounds()` lists it with a
  reason. Config failures are `CONFIG_INVALID` with a detail, and an unsupported config
  version is `PROTOCOL_MISMATCH` (#160).

### React Native (`@zcashlabs/zcash.js-native`)
- A new package, `@zcashlabs/zcash.js-native-voting`: the voting build of the native
  core, generated from the same source as `-native` and installed instead of it, never
  together. `build-react-native-package.js --variant voting` assembles it in
  `packages/react-native-voting`, and its `npm pack` checks it with
  `check-react-native-package.js --variant voting`. `@zcashlabs/zcash.js-voting`'s
  optional peer is now `-native-voting` (#190).
- The SDK loads whichever native package is installed, `-native` or `-native-voting`;
  the app imports neither. Metro needs `allowOptionalDependencies` (Expo's config sets
  it), and with pnpm or Yarn Plug'n'Play the native packages are optional peers of
  `@zcashlabs/zcash.js` (#205).
- `scripts/build-react-native-package.js` merges Android and iOS `build-mobile` outputs
  into one package, and `npm pack` refuses a package without both platforms or with
  stale libraries (#162). It refuses a voting build, and the companion peer pins are
  checked (#155).
- The Expo plugin checks the iOS deployment target set through `expo-build-properties`
  (#156).
- Both companion tarballs include the LICENSE (#158).
- The native library speaks gRPC over HTTP/2 (rustls with Mozilla's root certificates),
  and light-client calls on React Native use it: standard lightwalletd servers such as
  `https://testnet.zec.rocks:443` work directly, with no gRPC-Web proxy or streaming
  `fetch`. Passing `transportOptions.fetch` still selects gRPC-Web. A native request that a
  gRPC-Web-only server answers fails with `PROTOCOL_MISMATCH`, detail `GRPC_WEB_ENDPOINT`
  (#217).

### Wallet sync
- Sync no longer stops for good at busy blocks. Sixteen testnet blocks near 4683842 or
  4688444 (about 300 Orchard actions each) overran the native scan budget of 4096 note
  commitments per batch, and every later `sync()` failed with `RESOURCE_LIMIT`. A batch
  over a native budget is now retried smaller, down to one block, and the batch size
  grows back afterwards (#355).
- That rejection carries `detail: 'SCAN_BATCH_LIMIT'`. A single block over the budget,
  which valid chain data cannot produce, fails with recovery `none` instead of
  `configure`: no option changes the budget. `sync()` errors and `lastError` keep `detail`
  (#355).
- `sync({ target })` while another pass runs (a `watchSync` pass, say) waits for that pass
  to settle and then runs its own, instead of failing with `STORAGE_BUSY`. Its `signal`,
  or closing the wallet, ends the wait with `ABORTED` (#369).

### Light client
- A gRPC-Web request that a native gRPC server answers (content-type `application/grpc`)
  fails with `PROTOCOL_MISMATCH`, detail `NATIVE_GRPC_ENDPOINT`, and a hint, instead of
  `Invalid gRPC-Web response.` (#217).

### Wallet
- On Node, a process exits by itself once its wallets are closed. A signer returned by
  `accounts.create`, `import` or `restoreSigner` and not yet disposed kept the wallet
  worker thread and a MessagePort referenced, so the process never exited. An idle signer
  no longer holds the process; one with a call in flight still does. Disposing signers
  is still how their keys are cleared.

### Documentation
- A [coin-holder voting](docs/api/voting.md) chapter; `@next` install commands; React
  Native 0.79+ / Expo SDK 53+ minimums; `file://` paths on Expo; building both native
  platforms and the voting variant; `test:hermes`, `test:voting` and `docs:validate`
  prerequisites (#143).
- The React Native wallet example no longer passes a `fetch` to a native gRPC endpoint;
  the React Native pages describe both light-client transports and a streaming `fetch`
  for bare React Native apps (#217).
- A "Proving parameters" section on the platforms page, for every platform: size, the
  default host `https://download.z.cash/downloads/` and `baseUrl`, resume from the
  `.part` file (an aborted download keeps it; the page said it left none), the
  `ASSET_UNAVAILABLE` / `ASSET_INTEGRITY` failures, and the first-run experience (suggest
  Wi-Fi, download ahead, show progress with a counting `fetch`). The security page notes
  that the download host sees the device's IP address (#335).
- The React Native wallet module no longer downloads the Sapling parameters (about 51 MB)
  before every first send: its Ironwood-only wallets never load them. It stays closed when
  the app launches in the background, exposes the open wallet as `current`, and shares it
  through `use()`. The voting module runs on that wallet (with its `proving`) instead of
  opening the same directory again, which failed with `STORAGE_BUSY`, and closes voting
  before the wallet closes in the background (#369).

## 1.0.0-rc.2

- `@zcashlabs/zcash.js-voting` now ships the voting engine (`engine/engine.wasm`, the
  `wasm32-wasip1-threads` build), so voting on Node and in browsers no longer needs a Rust
  build. `createEngine`'s `wasm` option is optional and defaults to it. `engine/build.json`
  records the engine's native revision and SHA-256.
- The packages carry this complete changelog and their `next` publish configuration.

## 1.0.0-rc.1

Release candidate for 1.0. Install with `npm install @zcashlabs/zcash.js@next` (and the
`-native` and `-voting` companions at the same version).

### Breaking
- Stored wallets created with a pre-NU7 preset fail to open with `NETWORK_MISMATCH`; restore
  them from the mnemonic. See [0.1.4](#014).
- Node: requires a release line with the CVE-2026-111497 Brotli fix (22.23.4+, 24.22.1+,
  26.12.1+).
- Error codes: a damaged wallet file is `STORAGE_ERROR`, not `MIGRATION_REQUIRED`;
  `accounts.remove` reports `ACCOUNT_BUSY`; building reports `INSUFFICIENT_FUNDS`,
  `SYNC_REQUIRED` or `STALE_PROPOSAL` instead of `ROLE_PRECONDITION` (details below).

### Added
- React Native support with the same API, through the companion package
  `@zcashlabs/zcash.js-native`. The Zakura core runs as a native library (iOS
  XCFramework, Android `arm64-v8a`/`x86_64`) instead of WebAssembly.
- `native-filesystem` wallet storage on React Native, with optional at-rest
  encryption in the Node format.
- `nativeProving` and `downloadProvingParameters` for proving parameters read and
  verified by the native library.
- `transportOptions.fetch` to supply a `fetch` implementation (for example a
  streaming `fetch` on React Native).
- At-rest encryption for browser wallets: `browser-opfs` storage accepts
  `encryptionKey`, in the same format as Node and React Native (#33).
- `wallet.rewind({ height })` discards blocks after a rollback the app knows of, such as
  a test harness's `rollback` (#29).
- Private retrieval over PIR, opt-in with the wallet's `pir` option: `privateStatus`
  (transaction status), `recoverReceivers` (payments to one-time Ironwood receivers), and
  private Enhance during sync on native and WASI engines (#88). See
  [Private retrieval](docs/api/private-retrieval.md).
- `@zcashlabs/zcash.js-voting`: shielded coin-holder voting over Valar's `zcash_voting`
  (#92, #93, #94).
  - `createVoting(wallet, options)` runs eligibility, delegation, ballots and the round
    driver inside the wallet's own engine, signing with the wallet's key authority.
  - On React Native it uses the voting build of the native engine. On Node and in
    browsers, `@zcashlabs/zcash.js-voting/engine` hosts the same engine compiled for
    `wasm32-wasip1-threads` (`await createEngine({ wasm, root })` on Node,
    `await createEngine({ wasm, directory })` over OPFS in browsers, which need a bundler
    and cross-origin isolation).
  - An encrypted wallet's `voting.db` is encrypted with the wallet's key and kept in the
    wallet's directory; no extra key is needed.
- `runtime.engine` accepts an engine transport, so a wallet on Node or in a browser can
  run on the native engine with `native-filesystem` storage (#93).
- `createRoundBuilder` in `@zcashlabs/zcash.js-voting`: resolve a round's snapshot anchor,
  describe its ballot, and attest it, short of the coordinator-approved chain write (#95).
- `ErrorInfo.detail`: the runtime's own failure tag when a public code groups several
  causes, for example `SCAN_FAILED` or `CHAIN_MISMATCH` under `PROTOCOL_MISMATCH` (#125).

### Changed
- The Rust core is part of this repository: zcash.js builds from `bindings/` (the
  former `jp4g/zakura-bindings`, renamed to `zcashjs-bindings-*`) instead of a pinned
  external revision, and its CI runs here.
- Zakura upgrade: Common crates 5.4.0 and client rc9.8 (#87). Existing wallets migrate
  forward on open. One migration resets Ironwood one-time *recovery progress* (rebuilt
  on the next sync); notes, keys and transactions are untouched.
- The default wallet path adopts the bundled loader's Sapling parameter buffers instead
  of copying them, about 45 MiB less peak memory on a cold load in Node (#58).
- JSON-RPC parsing no longer requires `JSON.parse` reviver `context.source`; an
  equivalent strict parser is used when the engine lacks it.
- Cancellation and hashing no longer require `AbortSignal.any` or WebCrypto.
- The native bindings were restructured into shared core, WebAssembly and native
  crates. Behavior is unchanged, and a native/WebAssembly parity suite checks this.
- Node: any release line with the fix for the Brotli flaw CVE-2026-111497 is supported
  (22.23.4+, 24.22.1+, 26.12.1+); the package previously required 22.x (#117).
- Light-client streams are timed per message, not as one request, so `streamMempool` no
  longer times out before the next block and the consumer's pauses are not counted (#115).
- Buffered (non-streaming `fetch`) responses honor the transport's total limits, and a
  declared oversized body is refused before it is read (#116).
- A damaged wallet file reports `STORAGE_ERROR` (restore or rebuild), not
  `MIGRATION_REQUIRED`, which now means only a newer schema (#97).
- `accounts.remove` reports `ACCOUNT_BUSY` while an unresolved payment uses the account,
  and payments that completed or were abandoned no longer block removal (#107).
- `STORAGE_BUSY` and engine `TRANSPORT_ERROR`s are retryable. Building a transaction
  reports `INSUFFICIENT_FUNDS`, `SYNC_REQUIRED` or `STALE_PROPOSAL` for those causes
  instead of `ROLE_PRECONDITION` (#125).
- Broadcasts are capped at the 2,000,000-byte consensus maximum by every client, and
  subtree-root requests at 2^16 (#124).
- Voting: each `advance()` run has its own request channel, and requests nobody waits for
  are never sent (#109). A crashed WebAssembly voting engine fails fast with
  `WORKER_CRASHED` instead of hanging (#122).

### Fixed
- An unsynced journal header no longer looks like a wrong key and locks the wallet
  (#120).
- Writes that change nothing no longer invalidate reviewed proposals or history cursors
  (#108).
- Storage keys: one SDK copy, moved to the worker and zeroed on every path (#113).
- Reproducible builds no longer depend on the build machine's paths (#118).

## 0.1.4


- Native components are built from zakura-wasm-bindings v0.1.4, which no longer patches any
  upstream crate. Behaviour is unchanged.
- `PaymentState` now reports `lockExpiryHeight`, so apps can show when a signed but
  never-dispatched operation's inputs become spendable again (#36).
- The `mainnet` and `testnet` presets now include NU7 (mainnet 3543405, testnet 4465026),
  as version-2 network documents. Before this, preset wallets and light clients failed with
  `NETWORK_MISMATCH` against any server past NU7 activation (#30).
  **Breaking for stored wallets:** a database created with an earlier preset is bound to the
  old parameter bytes and now fails to open with `NETWORK_MISMATCH`. Such wallets cannot sync
  past NU7 anyway; restore them from the mnemonic with the new preset. To read one offline,
  open it with the old schedule passed explicitly through `encodeNetworkParameters` (no `Nu7`).
- `freshness: { mode: 'catch-up' }` now repeats `sync()` passes (up to 8, within
  `timeoutMs`) while each pass changes the wallet revision or the actionable enhancement
  count, instead of running exactly one. A finite `sync()` can reach its target with
  enhancement still outstanding, so `propose()`/`send()` right after a sync could fail with
  `SYNC_REQUIRED` and succeed on retry, which was common with NU7's 25 s blocks. A pass that
  changes nothing still ends with `SYNC_REQUIRED` (#35).

- Under Bun, a filesystem wallet whose worker died without an orderly close (crash,
  invalidation, runtime trap) can be reopened in the same process. Bun's
  `Worker.terminate()` leaves the worker's descriptors open, so the owner lease stayed held
  and reopening failed with `STORAGE_BUSY` until the process exited. Each wallet now records
  its descriptors in a shared ledger that the runtime reclaims after the worker has fully
  exited (native `zakura-wasm-bindings` v0.1.3) (#34).

## 0.1.3

- Idle wallets are much cheaper to keep synced (measured on a testnet wallet with 17
  transparent receivers: 21.6% → 2.6% CPU while watching):
  - `watchSync()` skips a full pass when the source tip is the block its last pass
    reached and the wallet revision is unchanged (one tip read and one local read per poll).
  - Standing unspent-address requests are answered once per target block instead of on
    every poll, and all due ones share one tip bracket and one `GetAddressUtxos` call
    (falling back to one request at a time if the combined inventory is too large).
  - The Node gRPC transport reuses one HTTP/2 channel across operations and closes it
    after 30 s idle, instead of a TCP+TLS handshake per request (~26 ms → ~5 ms CPU per
    unary call).
  One-off `sync()` calls still run full passes and answer every request.
- Target native `zakura-wasm-bindings` v0.1.2 from `jp4g/zakura-wasm-bindings`, with
  Node filesystem storage on macOS (`flock(2)` owner lease, `F_FULLFSYNC`) and Windows
  (exclusive-open owner lease under Node and Bun). CI runs the filesystem storage tests
  on macOS and Windows. The native runtime also gains ZIP-321 payment request parsing;
  the SDK does not expose payment request URIs yet.
- Accept lightwallet-protocol v0.6.0 servers alongside v0.5.0, so the documented
  `testnet.zec.rocks` endpoint no longer fails with `PROTOCOL_MISMATCH` (#28).
- Add an isolated native THS client with scoped tests and sandbox controls for
  local integration testing (#27).

- Add optional authenticated at-rest encryption for Node filesystem wallet
  storage (`storage.encryptionKey`), covering the database and rollback journal,
  with a new `STORAGE_KEY_MISMATCH` error for wrong or missing keys.
- `SYNC_REQUIRED` raised while refreshing the scan before submitting a finalized
  payment now always carries `operationId` and `paymentState`, so callers can see
  the signed transaction is retained and recover it with `broadcast` (#36).

## 0.1.2

- Add explicit `Nu7` custom network schedules using `zcash-js-network/2`,
  preserving version-1 bytes when `Nu7` is omitted (#23).
- Add regression coverage for legacy wallet/payment database reopen and browser
  OPFS persistence with both schedule formats. Changing an existing wallet's
  schedule still requires a new database; automatic schedule migration is not provided.
- Add THS NU7 Regtest checks for Ironwood/Sapling spending and saved-birthday
  recovery. Full-history recovery remains unqualified; the SDK remains experimental.
- Target native `zakura-wasm-bindings` v0.1.1 from `jp4g/zakura-wasm-bindings`.
- Update `@grpc/grpc-js` to 1.14.7 for GHSA-m9gg-hp2v-232j.

## 0.1.1

- Pin Node to 22.23.4 for the Brotli security update.
- Publish the public developer guide on GitHub Pages and update installation
  instructions and examples for 0.1.1 under the npm `latest` tag.
- The SDK remains experimental. This release adds no new transaction
  qualification.

## 0.1.0-rc.5

- Publish under `@zcashlabs/zcash.js`; update application imports to this scope.

- Build native components from the `zakura-wasm-bindings` v0.1.0 release.
  Runtime and proving assets remain bundled in npm; generated output stays out of Git.
- Add `getConsensusContext({ network, targetHeight })`, export the documented public types,
  and preserve actionable error codes with sanitized recovery guidance.

- Recognize Zaino's plain transaction ID in successful broadcast replies, while
  retaining lightwalletd's JSON-quoted format and exact transaction matching.

- Fix wallet sync missing funds sent to ordinary transparent receiving and
  change addresses by updating the bundled native wallet runtime (#14).

- Accept Zakura/Zaino's `test` label for configured Regtest light clients while
  retaining genesis and consensus checks. Normalize aliased tree states for
  native birthday resolution and wallet sync without changing address encoding.
  Network mismatch messages now identify the failed check without server values.

- Add `readGenesisHash(transport, { signal? })` for custom-network bootstrap
  using the existing HTTP transport, without application-written JSON-RPC.

- Rename the public `http` transport factory to `httpTransport`. Update imports
  and calls to the new name; transport options and behavior are unchanged.

## 0.1.0-rc.4 — wallet endpoint defaults

- `createWalletClient(endpoint, { network, storage })` configures network,
  light client, broadcaster, confirmations, observation and an Ironwood-only
  transaction policy. Storage remains explicit; startup recovery is offline.
- Complete option objects override defaults. The explicit component form keeps
  its offline/read-only configuration semantics.

## 0.1.0-rc.3 — built-in network and light-client defaults

- `defineNetwork()` defaults to mainnet; `defineNetwork('testnet')` selects the
  package-pinned testnet genesis and activation schedule. Full definitions still work.
- `await createLightClient(endpoint, { network: 'testnet' })` replaces application
  network/transport boilerplate. Endpoint-only calls default to mainnet. Network
  objects and transport options remain explicit overrides; handshake checks are unchanged.
- Existing `createLightClient({ network, transport })` stays synchronous.
- No new dependencies or runtime/proving assets. This version needs owner publication.

## 0.1.0-rc.2 — observation and enhancement fixes

- Payment observation distinguishes temporary tip lag from malformed or conflicting
  evidence. Finite reads retry at most three times with cancellable 250 ms spacing;
  payment events/wait continue polling through this narrowly classified condition
  without committing incoherent observations or resubmitting transactions (#176).
- Tip-dependent unspent enhancement remains pending when the source advances
  beyond the finite scan target or moves during inventory collection. Revision
  races replan normally; explicit historical targets and hash checks remain intact
  (#177). Continuous sync can fulfill deferred requests on a later scan.
- Historical database migration and full live-browser sending remain unqualified.
  This candidate requires owner publication; it does not change installed rc.1.

## 0.1.0-rc.1 — single-import release candidate

- Initial single-import release candidate.
- Wallet creation defaults to the included baseline WASM engine, worker and
  storage adapters. Runtime configuration is an optional advanced override.
- Canonical Sapling proving parameters are included and load only when needed.
  Ironwood execution does not require downloading those Sapling parameter files.
- Node reads package assets locally. Browser application bundlers emit lazy assets
  alongside application JavaScript; the root import does not start a wallet.
- Native builds verify locked dependencies, policy patches and tool identities;
  source-path normalization enables byte-identical builds across source/cache paths.
- Builds verify bundled asset hashes, license inventory, manifest pins and worker
  source correspondence. Normal `npm pack` runs those checks before packaging.
- Sync revalidates and replans after mid-run source-view changes and stale native
  revisions, with bounded retries and unchanged explicit targets (#172, #173).
- Explicit submission refreshes a scan left behind during proving without
  replacing finalized bytes or retrying broadcast (#174).
- Payment observation retries when the chain advances during its reads, while
  continuing to reject stable inconsistent evidence.

This prerelease is not fully release-qualified. Persistent Node storage is
Linux-only; historical wallet-database migration is unqualified. Browser reads,
funded Ironwood receipt, proving/signing and OPFS reopen passed, but the full live
browser send/receive round trip remains blocked by endpoint transaction lookup.
The Node test application uses concurrent scan/observe confirmation. The owner
controls npm publication under the `next` tag; release tracking is in issue #165.
