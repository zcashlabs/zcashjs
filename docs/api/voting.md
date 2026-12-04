# Coin-holder voting

`@zcashlabs/zcash.js-voting` adds shielded coin-holder voting to a wallet. It runs Valar
Group's [`zcash_voting`](https://github.com/valargroup/zcash_voting) (draft ZIPs 1198, 1200
and 1244): eligibility at a snapshot, delegation, ballots and the round driver. Voting
runs inside the wallet's own engine and uses the wallet database that engine already owns.
Delegation is signed by the wallet's key authority, so no spending key leaves the engine.

The engine opens no connections. The package makes every request the engine needs (vote
chain, helpers, vote-tree sync, PIR) with `fetch`, on the JavaScript thread.

The package is an experimental prerelease. The full package README is in the
[repository](https://github.com/zcashlabs/zcashjs/blob/main/packages/voting/README.md).

## Install

The packages share one version, install from the `next` tag, and pin each other's
exact version. Install them together:

```sh
# Node and browsers
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-voting@next
# React Native also needs a voting build of the native core
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native-voting@next @zcashlabs/zcash.js-voting@next
```

On React Native, `@zcashlabs/zcash.js-native-voting` replaces `@zcashlabs/zcash.js-native`.
For one platform, install `-native-voting-android` or `-native-voting-ios` instead. Install
one native package per platform, never two.

## Where it runs

| Platform | Engine | Notes |
| --- | --- | --- |
| Node | `engine.wasm` (the voting engine for `wasm32-wasip1-threads`) in worker threads | Shipped in the package |
| Browsers | The same `engine.wasm` in dedicated workers, files in OPFS | Needs a bundler and cross-origin isolation |
| React Native | `@zcashlabs/zcash.js-native-voting` (or `-native-voting-android`, `-native-voting-ios`), the voting build of the native library | See [React Native](#react-native) |

On Node and in browsers, the wallet does not use the SDK's bundled WebAssembly runtime.
It runs on the voting engine, passed as `runtime.engine`, with `native-filesystem` storage
whose paths are inside the engine's own file system.

## Start the engine on Node

`engine.wasm` (about 34 MB) ships in `@zcashlabs/zcash.js-voting` as `engine/engine.wasm`,
and `createEngine` loads it by default. The package's `engine/build.json` records its
SHA-256 and the `bindings/` revision it was built from.

```ts
import { createWalletClient } from '@zcashlabs/zcash.js';
import { createEngine } from '@zcashlabs/zcash.js-voting/engine';
import { createVoting } from '@zcashlabs/zcash.js-voting';

export async function openOnNode(endpoint: string, key: Uint8Array, config: string) {
  const engine = await createEngine({
    root: '/var/lib/my-app/zcash', // an existing directory; the engine sees it as `/`
  });
  const wallet = await createWalletClient(endpoint, {
    network: 'testnet',
    runtime: { engine },
    storage: { kind: 'native-filesystem', path: '/wallet', encryptionKey: key }, // `<root>/wallet`
  });
  const voting = await createVoting(wallet, { engine, config, network: 'testnet', walletId: 'main' });
  return { engine, wallet, voting };
}
```

`createEngine` returns a promise on Node and in browsers; await it. `root` must be an
existing directory. The optional `wasm` loads the engine from elsewhere: a path, a `file:`
URL, a `Uint8Array` or an `ArrayBuffer`. The bundled file is also exported as
`@zcashlabs/zcash.js-voting/engine.wasm`, for example
`fileURLToPath(import.meta.resolve('@zcashlabs/zcash.js-voting/engine.wasm'))`.
Bad options reject with `INVALID_ARGUMENT`, including an `http(s)` URL as `wasm` (Node
loads the engine from a path, a `file:` URL or bytes). `maximumPages` (and in browsers
`initialPages`) are checked before the module is compiled; `maximumPages` is capped at
the module's declared maximum memory.

Wallet and voting paths are absolute paths inside `root`. A path that leads out of the
root, for example through a symlink, is refused. A second engine is a second owner with
its own root.

## Start the engine in a browser

```ts
import { createEngine } from '@zcashlabs/zcash.js-voting/engine';

export async function startInBrowser() {
  return createEngine({
    directory: 'zcash-voting', // the OPFS directory the engine sees as `/` (the default)
  });
}
```

The browser engine needs:

- **A bundler.** The engine's host worker imports the bare specifier
  `@zcashlabs/zcash.js/engine-host`, and the engine starts its workers with
  `new Worker(new URL('./x.js', import.meta.url), { type: 'module' })`. webpack 5 and Vite
  handle both without configuration. Plain rolldown or Rollup need a worker plugin:
  without one, `createEngine` rejects with `RUNTIME_UNAVAILABLE` and a message naming
  the bundler requirement. Without a bundler, the bare `engine-host` import does not
  resolve. The package's `./engine` export has a `browser` condition, so a tool run with
  `--conditions=browser` gets the browser engine.
- **The engine module as an asset.** By default the engine loads the `engine.wasm` it
  ships through `new URL('./engine.wasm', import.meta.url)`, which webpack 5 and Vite emit
  as an asset. To serve it yourself, pass `wasm`: a URL, a `Response`, bytes or a compiled
  `WebAssembly.Module`. The file is exported as `@zcashlabs/zcash.js-voting/engine.wasm`;
  with Vite you can `import wasm from '@zcashlabs/zcash.js-voting/engine.wasm?url'`.
- **Cross-origin isolation.** Engine threads share WebAssembly memory, which needs
  `SharedArrayBuffer`. Serve the page with `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`). Without it,
  `createEngine` rejects with `RUNTIME_UNAVAILABLE`.

Then open the wallet and voting as on Node, with `runtime: { engine }` and
`native-filesystem` paths inside the OPFS directory.

### `runtime.engine` and `engine-host`

`runtime.engine` on `createWalletClient` runs the wallet on a native engine instead of
the bundled WebAssembly runtime. It accepts an engine transport (the Node engine, which
the SDK calls directly) or an engine host (the browser engine, which runs in a worker:
the SDK hands it a `MessagePort` with `connect(port)`). The wallet then takes
`native-filesystem` storage.

`@zcashlabs/zcash.js/engine-host` exports `serveNativeWallet(port, transport)`, which the
browser engine's worker uses to serve the wallet owner over that port. Applications that
use the voting engine do not call it themselves.

### Engine failures and closing

The WebAssembly engine cannot unwind. A Rust panic on any engine thread aborts it, and
with it every wallet and voting run in that engine. Calls in flight and later calls then
reject with `WORKER_CRASHED` instead of waiting forever. Close the engine and create a new
one; wallet and voting databases are intact and reopen.

`createEngine` rejects with a code when the engine cannot start:

- `RUNTIME_UNAVAILABLE`: no cross-origin isolation in a browser, a worker script that did
  not load (an unbundled engine), a `wasm` that is a WebAssembly module but not the
  voting engine, or an engine with another ABI version.
- `ASSET_UNAVAILABLE` (browsers): fetching `wasm` failed or returned an HTTP error; the message
  names the URL and status.
- `STORAGE_ERROR`: the OPFS directory could not be opened.
- `WORKER_CRASHED`: an engine thread crashed during startup.

A `wasm` that is not WebAssembly at all rejects with the platform's `CompileError`.

`engine.start()` always returns a promise; on a closed or crashed engine it rejects with
`CLOSED` or `WORKER_CRASHED`.

`engine.close()` returns a promise and stops every engine thread. Close voting and
wallets first. Calls on a closed engine, and calls the close interrupts, fail with
`CLOSED`.

## React Native

On React Native, voting needs the **voting build** of the native library:
`@zcashlabs/zcash.js-native-voting` for both platforms, or `-native-voting-android` and/or
`-native-voting-ios`, installed instead of the wallet build. Never install two native
packages for one platform: the Expo plugin and the package's JavaScript refuse that. The
builds come from the same source and are set up the same way (see
[Platforms](platforms.md#react-native)); in the Expo `plugins`, name the package you
installed. After switching from one to the other, rebuild the native app. The app imports neither package and needs no code change: the SDK loads
whichever is installed. The wallet runs on it directly, so `createVoting` needs no
`engine` option. Wallet-only apps keep a wallet build; with one,
`createVoting` fails with `RUNTIME_UNAVAILABLE` ("The native engine was built without
voting").

To build `-native-voting` from source, see [Build from source](building-locally.md#voting).

## Open voting

```ts
import type { WalletClient } from '@zcashlabs/zcash.js';
import { createVoting } from '@zcashlabs/zcash.js-voting';

export async function openVoting(wallet: WalletClient) {
  return createVoting(wallet, {
    // A pinned static config: the checksum authenticates it, and it names the keys that sign each round.
    config: 'https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f',
    network: 'testnet',
    walletId: 'main',
    // engine,  // Node and browsers: the engine the wallet runs on
  });
}
```

- `config` must be an absolute `http(s)` URL of a static config pinned by its SHA-256
  checksum: `?checksum=sha256:` followed by 64 hex digits. A URL without the pin fails
  with `INVALID_ARGUMENT`. `allowUnpinnedConfig: true` accepts an unpinned URL and trusts
  whatever static config the server returns, so use it only for a config you control,
  such as a local test deployment. The static config names the dynamic config and vote
  servers, and the keys that must sign each round's election key.

  The pin above is Valar's staging config. To pin another static config, take the
  SHA-256 of its exact bytes, after checking its contents:

  ```sh
  curl -fsS https://voting.valargroup.dev/stage/static-voting-config.json | sha256sum
  ```
- `path` is the voting database. Omit it: it defaults to `voting.db` in the wallet's
  directory. An **encrypted** wallet requires the default, because its voting data is
  encrypted with the wallet's key; passing a `path` for an encrypted wallet fails with
  `INVALID_ARGUMENT`. An unencrypted wallet may choose another path inside the engine's
  file system.
- `network` must be the wallet's network: a wallet on another network (a custom wallet
  network is never `mainnet`) rejects with `NETWORK_MISMATCH`.
- `walletId` scopes this wallet's voting state within the database.
- `fetch` replaces the global `fetch` for every request. `signal` cancels only
  `createVoting`'s own config fetches; later calls take their own signal.
- `maxConcurrentRequests` (1 to 256, default 16) is how many of the round driver's
  requests `advance` performs at once. See [The round driver](#the-round-driver).

Every call that can wait on the network takes a `signal`, and rejects with `ABORTED`
when it aborts:

| Call | Where the signal goes |
| --- | --- |
| `createVoting(wallet, options)` | `options.signal` |
| `round(roundId, { signal })` | options |
| `ballot(roundId, choices, { signal })` | options |
| `eligibility(roundId, input)`, `setupBundles(roundId, input)` | `input.signal` |
| `advance(roundId, { signal })` | options |
| `resolveAnchor({ …, signal })` | arguments |

For `round`, `ballot`, `eligibility` and `setupBundles`, the signal cancels the wait for
the round's metadata; calls sharing one fetch keep it until the last of them aborts.
Every config, round and PIR request also has a fixed 30-second timeout, and fails with
`TRANSPORT_ERROR` without a full response by then.

A round entry in the config that does not decode, or that no trusted key signed, is left
out of `rounds()`. `voting.skippedRounds()` lists it as
`{ roundId, reason: 'malformed' | 'unauthenticated', detail? }`, and the other rounds stay
usable. A static or dynamic config that fails to decode or validate, including one that
lists no dynamic config URLs or no vote servers, rejects `createVoting` with
`CONFIG_INVALID` (the message says why). One advertising versions this build does not
support rejects with `PROTOCOL_MISMATCH`.

`createVoting` tries the dynamic config mirrors in order and uses the first that fetches
and validates. When every mirror fails, it rejects with the last mirror's error:
`TRANSPORT_ERROR` if that mirror could not be fetched, `CONFIG_INVALID` or
`PROTOCOL_MISMATCH` if it was fetched but refused. `round()` tries the vote servers the
same way.

## Vote

```ts
import type { Voting } from '@zcashlabs/zcash.js-voting';

/** The first round still open for ballots: ACTIVE, with its end in the future. */
export async function openRound(voting: Voting) {
  const [open] = await voting.openRounds();      // one request; each round bound to the signed config
  return open;                                   // { roundId, round } or undefined
}

export async function vote(voting: Voting, hotkeySecret: Uint8Array) {
  const open = await openRound(voting);
  if (!open) return undefined;
  const { roundId, round } = open;
  // hotkeySecret: this wallet's hotkey for the round, loaded from secure storage (see "The hotkey").
  await voting.ballot(roundId, round.proposals.map(p => ({ proposalId: p.id, option: p.options[0]?.index ?? null })));
  const report = await voting.advance(roundId, { hotkeySecret });
  return report.quiescence.kind; // what the round needs next, for example 'needs_bundle_setup'
}
```

`openRounds()` makes one request, for the vote server's overview of the rounds not yet
finalized (`/shielded-vote/v1/rounds/overview`), keeps the rounds that are `ACTIVE` with
`voteEndTime` still ahead, and binds each to the signed config as `round()` does: rounds the
config does not authenticate, and entries that do not decode, are left out without failing
the others. It writes nothing to the voting database. `nowSeconds` replaces the clock for
tests. A server without the overview gets one request for its full round list
(`/shielded-vote/v1/rounds`), which holds every round the chain has had: 7.5 MB, 1,679
rounds on staging. Neither takes a status filter or pages, and the servers send no `ETag`
or `Last-Modified`, so the list is reused for 60 seconds; `openRounds({ fresh: true })`
fetches it again and `refresh()` drops it.

`round(roundId)` fetches one round's metadata, binds it, and registers the round in the
voting database; the other calls on that round use what it fetched. Authenticating the
config takes about a second for a large config, so the engine does it once per config: in
`createVoting` (and `refresh()`), on a runtime of its own, off the JavaScript thread on
React Native and Node. Later calls reuse that result for the same bytes.

The dynamic config is fetched once, by `createVoting`. `voting.refresh()` fetches it again,
for rounds published since; `rounds()`, `skippedRounds()` and `openRounds()` then use it.

Each proposal's `options` carry their `index`, the value a choice's `option` takes (the
example picks each proposal's first option); `option: null` skips a proposal.

### The hotkey

The hotkey is the key the account's voting weight is delegated to, and the key every
ballot in the round is cast with. Once an account has delegated to a hotkey, only that
hotkey can vote with the weight: a different hotkey on a later run loses the round's vote.

`deriveHotkey(roundId, { accountId, signerToken })` makes the hotkey recoverable. The
engine derives it from the account's spending key (so from the mnemonic) and the round id:
the same mnemonic, account and round give the same hotkey on any device, so it survives an
uninstall, a new phone, or an app that lost its copy mid-round. Another round, or another
account, gives an unrelated hotkey. `signerToken` is the one `signer()` returns for the
account.

- **Derive it, and keep a copy only as a cache**: in the Keychain on iOS and
  Keystore-backed storage on Android (for example `expo-secure-store`, set up as in
  [Secrets](react-native-wallet.md#secrets)), the operating system's credential store on
  desktops, keyed by wallet and round. Load the copy on later runs, so voting does not
  need the mnemonic again; derive it again (and so ask for the mnemonic) when the copy is
  gone.
- Keep the copy like a mnemonic. Delete it once `advance` reports `no_work_left`. Do not
  delete it on `round_closed` alone: that comes from the vote server's unsigned status or
  the device's clock (see [Trust](#trust)), so a dishonest server or a wrong clock could
  claim an open round is closed. Losing the copy now only costs another mnemonic prompt,
  but the round is still worth resuming until the chain is done with it.
- A round started with a hotkey from `generateHotkey()` (random, and not recoverable) must
  keep using that one: load it, never derive or generate another for that round.

Why derived and not stored in `voting.db`: the database is lost in exactly the cases that
lose the hotkey (an Android uninstall deletes the app's files and Keystore keys, and a new
device has neither), and an unencrypted wallet's `voting.db` would hold the hotkey in
plaintext. A derived hotkey is recovered from the mnemonic the voter keeps anyway, and with
it, zcash_voting rebuilds the same delegation (`recoverable_bundle_policy_v1`) after the
voting database is lost. Deriving it is safe because nothing about the voter becomes
linkable: the derivation is a keyed BLAKE2b-512 PRF, keyed with the account's Orchard
spending key, with a personalization (`ZcashJS_VotingHK`) used for nothing else and the
network and round id as input, so each round and account gets its own hotkey, as
zcash_voting asks of a fresh one, and without the spending key the hotkey cannot be told
apart from a random one or tied to the account or its other rounds. Anyone who could derive
it already holds the spending key, and so the funds and the delegation; the hotkey reveals
nothing about the spending key.

```ts
import type { Voting } from '@zcashlabs/zcash.js-voting';

/** The app's secure storage (expo-secure-store on React Native, the OS keychain on Node). */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], b => parseInt(b, 16));

/**
 * The account's hotkey for the round: the cached copy, or derived again from a signer token
 * (`signerToken()` asks for the mnemonic only then) and cached.
 */
export async function hotkeyFor(voting: Voting, store: SecretStore, walletId: string, roundId: string,
  accountId: string, signerToken: () => Promise<number>) {
  const key = `voting-hotkey.${walletId}.${roundId}`;
  const cached = await store.get(key);
  if (cached) return fromHex(cached);
  const { secret } = await voting.deriveHotkey(roundId, { accountId, signerToken: await signerToken() });
  await store.set(key, toHex(secret)); // a cache: deriving again gives the same hotkey
  return secret;
}
```

`signer()` tokens last as long as the wallet is open: after an app restart, delegating
needs `signer()` again, and so the mnemonic again. Load it from secure storage only when
the round needs a delegation (`needs_bundle_setup` or `needs_delegation_signatures`) or
the hotkey's cached copy is gone, pass it as bytes, and clear them after the call.

`round.status` is a `RoundStatus`: `PENDING` (4) while the key ceremony runs, `ACTIVE`
(1) while voting is open, `TALLYING` (2) after `voteEndTime`, `FINALIZED` (3) once
tallied, and `CEREMONY_FAILED` (5). `voteEndTime` is in Unix seconds. `ballot` rejects
with `INVALID_ARGUMENT` for an empty `choices` (skip a proposal with `option: null`
instead) or a round that no longer takes ballots.

Delegating the account's notes needs the account's ID, a signer token from its mnemonic,
and the tree state at the round's snapshot height. The wallet must be synced at least to
that height first: `eligibility` and `setupBundles` fail with `SYNC_REQUIRED` otherwise.

```ts
import type { LightClient, WalletClient } from '@zcashlabs/zcash.js';
import type { Round, Voting } from '@zcashlabs/zcash.js-voting';

export async function delegate(wallet: WalletClient, light: LightClient, voting: Voting,
  roundId: string, round: Round, mnemonic: string) {
  const [account] = await wallet.accounts.list();
  if (!account) throw Error('The wallet has no account');
  const accountId = account.id;                                  // the wallet's account UUID
  const height = round.roundParams.snapshot_height;              // the round's snapshot
  const state = await light.getTreeState({ height });
  await wallet.sync({ target: state.point });                    // scan at least to the snapshot
  const treeState = state.encoded;                               // TreeState protobuf bytes

  const signerToken = await voting.signer(accountId, mnemonic);
  // The recoverable hotkey; cache it as "The hotkey" shows, so voting later needs no mnemonic.
  const { secret: hotkeySecret } = await voting.deriveHotkey(roundId, { accountId, signerToken });
  const eligibility = await voting.eligibility(roundId, { accountId, treeState });
  if (!eligibility.eligible) return undefined;                   // no eligible notes at the snapshot
  await voting.setupBundles(roundId, { accountId, treeState }); // the account's notes at the snapshot, in bundles
  return voting.advance(roundId, {
    hotkeySecret,
    delegation: { accountId, signerToken, treeState },
  });
}
```

Close voting when the app is done with it: `await voting.close()`.

Round ids are 64 hex digits, as `rounds()` returns them. Any other `roundId` fails with
`INVALID_ARGUMENT` before a request is made.

`light` is a [light client](light-client.md) on the same network. Pass the `encoded`
bytes of the SDK's `TreeState`, not the object itself.

Byte inputs must be `Uint8Array`s: `hotkeySecret` (64 bytes) and `treeState` for
`eligibility`, `setupBundles` and `delegation`. A string, an object or another array
type fails with `INVALID_ARGUMENT` naming the field.

`eligibility` resolves `{ eligible: false }` with zero counts for an account with no
spendable notes at the snapshot, or whose notes do not reach the minimum voting weight;
`setupBundles` rejects with `NOT_ELIGIBLE` for it. `signer(accountId, mnemonic, passphrase?)` takes the
mnemonic and passphrase as strings or UTF-8 `Uint8Array`s, as `accounts.import` does;
with bytes, clear them after the call.

`delegation.roundName` defaults to the round's title.

### The round driver

`advance(roundId, options)` runs the round's driver in the engine until it has nothing
more to do, performing its network requests meanwhile. It returns a report;
`report.quiescence.kind` says why it stopped (see
[What to do after a run](#what-to-do-after-a-run)). Call it again later to make progress,
for example when the round enters a new phase. `onProgress` reports the run as it goes
([Progress](#progress)), and `trackShares` finishes what the driver leaves to a timer
([Delayed share work](#delayed-share-work)).

Once voting has ended (status past `ACTIVE`, or `voteEndTime` reached), the app can no
longer act: `advance` returns `{ quiescence: { kind: 'round_closed', status, unmet? } }`,
with the round's `status` and, in `unmet`, what the driver would otherwise have asked
for. A finalized or failed round is not driven at all.

The driver runs on a thread of its own, not on the wallet's: `sync`, balances and sends
go on while it proves. It reads the wallet through read-only connections. Its network
requests go through your `fetch`, up to `maxConcurrentRequests` at once (default 16).
Each request is answered as soon as it settles, before its own deadline. Lower the limit
only if the network can't take that many parallel requests: the driver sends a vote's
helper shares in parallel, and a share answered after its deadline is retried.

The driver judges the round's phase by the system clock. `nowSeconds` (Unix seconds)
replaces that clock for one run, for tests that drive a round through its phases; omit
it otherwise.

Pass `signal` to stop a run:

```ts
import type { Voting } from '@zcashlabs/zcash.js-voting';

export function advanceUntilStopped(voting: Voting, roundId: string, hotkeySecret: Uint8Array) {
  const controller = new AbortController();
  const run = voting.advance(roundId, { hotkeySecret, signal: controller.signal });
  return { run, stop: () => controller.abort() }; // run rejects with ABORTED once the driver has stopped
}
```

Stopping cancels the driver in the engine:

- Requests in flight are aborted through their `fetch` signal, and the driver never
  sends another.
- The driver stops at its next checkpoint: between proofs, between steps, and in any
  wait. A proof already running is not interrupted. It completes first, and its result
  is kept for the next run.
- So `advance` rejects within moments when the driver is between proofs or waiting on
  the network. During a proof, it rejects when that proof ends. zcash_voting's own
  timings on a desktop are up to about 8 s for a delegation proof and about 6.5 s for a
  vote proof. A phone is likely several times slower.

Closing the wallet while a run is in progress cancels the driver the same way, and
`wallet.close()` waits for the driver to stop.

`voting.close()` stops every running `advance()`; those calls reject with `CLOSED`. It
waits for every call in flight to end, so for a run that is proving, until the proof
ends. Then it closes the voting database. Calls still
waiting (on a round fetch, say) when it runs, and later calls, reject with `CLOSED`.
Calling `close()` again returns the first call's promise. Closing the wallet closes its
voting database too; `voting.close()` after that (or after the engine closed) still
resolves.

### What to do after a run

`report.quiescence.kind` is every reason a run stops. The fields named in brackets are on
`report.quiescence`.

| `kind` | What it means | What the app does |
| --- | --- | --- |
| `needs_ballot` | Proposals without a decision (`open_proposals`), or recorded choices for proposals the round no longer lists (`unrostered_intents`). | Ask the voter, call `ballot()`, then `advance()` again. |
| `needs_bundle_setup` | The account's notes are not split into bundles yet. | `setupBundles()` (the wallet synced to the snapshot), then `advance()` with `delegation`. |
| `needs_delegation_signatures` | Bundles (`bundles`) wait for a signature the driver cannot make itself. | `advance()` again with `delegation` (a `signerToken` from `signer()`). |
| `background_share_work_only` | The vote is cast; only helper shares (`shares`) a helper accepted, or may hold, remain. They finish by confirmation polling, which `advance()` never does. | Call `trackShares()` on a timer (see [Delayed share work](#delayed-share-work)). Nothing for the voter to do. |
| `no_work_left` | Nothing is owed for this round. | Stop driving it. |
| `round_closed` | Voting has ended (status past `ACTIVE`, or `voteEndTime` reached); `unmet` is what the driver would otherwise have asked for. | Stop asking the voter. Keep calling `trackShares()` until vote end while shares are unconfirmed. |
| `failures` | Every remaining step belongs to a bundle a failure skipped this run (`report.failures`, `report.skipped_bundles`). | Show the failure; `advance()` again later (on the next foreground or after a backoff, say a minute). A run starts every bundle afresh. |
| `chain_recovery_stalled` | A submission's recovery ended without a result (`step`, `chain_outcome`); it is not lost. | `advance()` again later, with a backoff. |
| `chain_terminal` | A chain submission ended without a confirmation (`step`, `chain_outcome`). A rejected combined delegation-and-vote batch is retired and cast afresh on the next run. | `advance()` again once; if it repeats, show the outcome and stop. |
| `persisted_chain_terminal` | A stored submission is terminal and plans no retry, so the run cannot advance it. | Show it as needing attention and stop driving the round automatically; it needs a new app or SDK version, or support. |
| `pass_budget_exhausted` | The run hit the driver's dispatch budget with work left (`remaining`), an invariant-level event. | Report it (telemetry), then `advance()` again. |
| `cancelled` | The driver was cancelled from inside (`advance()` itself rejects with `ABORTED` or `CLOSED` when the app stops it). | `advance()` again when the app resumes. |

A run can also record failures and still end with another kind (`report.failures`): show
them, since a later run starts every skipped bundle afresh.

### Progress

`onProgress` receives the driver's events while the run goes, then one `quiescence`
event with the run's outcome. Proofs are the slow part: a `step_progress` event whose
`progress.kind` is `delegation` reports the delegation proof (`delegation_progress`
`proof_starting`, then `proof_complete`), and one whose `progress.kind` is `vote_commit`
reports a vote proof (`vote_commit_stage` `proof_starting`, `proof_progress` with
`proof_progress` from 0 to 1, then `share_payloads_building` once the proof is done).
`plan_refreshed` carries the `tally` (`completed_proposals` of `total_proposals`). A
callback that throws does not stop the run. The engine keeps the latest 256 events for
the callback; if the app falls behind, `events_dropped` says how many it missed.

```ts
import type { RoundEvent, Voting } from '@zcashlabs/zcash.js-voting';

export function advanceWithProgress(voting: Voting, roundId: string, hotkeySecret: Uint8Array,
  show: (text: string) => void) {
  return voting.advance(roundId, {
    hotkeySecret,
    onProgress: (event: RoundEvent) => {
      if (event.kind === 'plan_refreshed') show(`${event.tally.completed_proposals}/${event.tally.total_proposals} proposals`);
      if (event.kind === 'step_progress' && event.progress.vote_commit_stage === 'proof_starting') show('Proving a vote…');
      if (event.kind === 'step_progress' && event.progress.delegation_progress === 'proof_starting') show('Proving the delegation…');
      if (event.kind === 'quiescence') show(event.quiescence.kind);
    },
  });
}
```

### Proof cost

Delegating takes one delegation proof (ZKP1) per bundle; voting takes one vote proof
(ZKP2) per bundle and proposal. From `zcash_voting`'s own proof tests, built for release
on a loaded 8-core x86 machine:

| Proof | Wall time | CPU time | Peak memory |
| --- | --- | --- | --- |
| ZKP1 (delegation, key generation included) | 8.2 s | 15 s | 339 MB |
| ZKP2 (vote) | 6.3–6.6 s | 10.3 s | 216 MB |

A ballot of several proposals is minutes of CPU on a desktop, and on a phone likely
several times that (an estimate, not measured). Show progress, keep the screen on while
it runs, and run it in the foreground: see [Resume and background work](#resume-and-background-work).

`maxProofConcurrency` (1 to 15, default 1) is how many vote proofs a run proves at once.
Each proof already uses several cores, so more at once shortens the run less than it
multiplies memory (about 220 MB per proof). The default keeps a phone well inside the
memory an app may use in the foreground; Node, desktops and phones with plenty of
memory can use 2 or 3 (`zcash_voting`'s own default is 3).

### Resume and background work

A run's progress is durable. If the app is suspended or killed mid-run, nothing done is
lost: the next `advance()` continues from the last saved step (a proof cut off is
proved again). So the app needs no state of its own beyond which rounds it is voting in,
the hotkey, and the delegation inputs. On app start and whenever the app returns to the
foreground, drive every round in progress until it needs the voter or has nothing left:

```ts
import type { RoundReport, Voting } from '@zcashlabs/zcash.js-voting';

export type Next = 'ask' | 'retry' | 'track' | 'done' | 'attention';

/** What the app does after a run (see "What to do after a run"). */
export function nextStep(report: RoundReport): Next {
  switch (report.quiescence.kind) {
    case 'needs_ballot': case 'needs_bundle_setup': case 'needs_delegation_signatures': return 'ask';
    case 'background_share_work_only': return 'track';
    case 'no_work_left': case 'round_closed': return 'done';
    case 'persisted_chain_terminal': return 'attention';
    default: return 'retry'; // failures, chain_recovery_stalled, chain_terminal, pass_budget_exhausted, cancelled
  }
}

/** On start and on every return to the foreground. Stop it (`signal`) when the app leaves the foreground. */
export async function resume(voting: Voting, rounds: readonly { roundId: string; hotkeySecret: Uint8Array }[],
  signal: AbortSignal) {
  const next = new Map<string, Next>();
  for (const { roundId, hotkeySecret } of rounds) {
    let step: Next = 'retry';
    for (let attempt = 0; step === 'retry' && attempt < 3 && !signal.aborted; attempt++) {
      step = nextStep(await voting.advance(roundId, { hotkeySecret, signal }));
    }
    next.set(roundId, step);
  }
  return next; // 'track' rounds: schedule trackShares (below); 'retry' rounds: try again on the next resume
}
```

Pass `delegation` too while the round still needs it (`needs_delegation_signatures`,
or after `setupBundles`): it needs a `signer()` token, and `signer()` needs the mnemonic
again after every app start.

#### Delayed share work

After a vote is cast, its shares go to helpers, which publish them at deliberately
staggered times so a vote cannot be linked to its shares by timing. Apart from one share
sent at once, each share's time is drawn at random from up to 7 days later
(`SHARE_SUBMIT_AT_MAX_DELAY_SECONDS` in zcash_voting), and never after the round's
last-moment window begins: two fifths of the time from the key ceremony to `voteEndTime`,
at most six hours, before `voteEndTime`. Inside that window, or for a round too short
for one, shares are sent at once.
Until each share is confirmed, the wallet must check on it and send it to another helper
if it is overdue. `advance()` never does this: it ends with `background_share_work_only`
(or later `no_work_left`). `voting.trackShares(roundId)` does one pass of that work and
returns when to do the next (`next_delay_seconds`, or `null` when nothing is pending):

```ts
import type { Voting } from '@zcashlabs/zcash.js-voting';

/** Runs share passes while the app is in the foreground; stop it with `signal`. */
export function trackShares(voting: Voting, roundId: string, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pass = async () => {
    let delay: number | null;
    try {
      delay = (await voting.trackShares(roundId, { signal })).next_delay_seconds;
    } catch {
      delay = signal.aborted ? null : 60; // a helper or the network failed: try again in a minute
    }
    if (delay !== null && !signal.aborted) timer = setTimeout(pass, delay * 1000);
  };
  signal.addEventListener('abort', () => clearTimeout(timer));
  void pass();
}
```

A pass that runs late is not lost work: it confirms what it can and resends overdue
shares, as long as it runs before the round's `voteEndTime`, after which nothing can be
resent. Make sure one runs in the last hours before the end.

On React Native:

- **Foreground.** Listen to `AppState`. On `active`, run the resume loop and start the
  share timer for each round that needs it. On `background`, abort both: `advance()`
  rejects with `ABORTED` once the driver has stopped, and the next resume continues
  from the last saved step. Ignore `inactive`: a Face ID or keychain prompt (unlocking
  the mnemonic, say), a call or Control Center makes iOS `inactive` for a moment, and
  aborting there would stop the vote silently. Wait for the aborted run to end before
  resuming that round, so two drivers never run on one round.
- **Leaving the foreground mid-proof.** The OS suspends the app within seconds (iOS) or
  may stop it later (Android). On iOS, `UIApplication.beginBackgroundTask` buys about 30
  seconds to abort. That is not enough to finish a run, and maybe not enough for the
  driver to stop: it stops once the proof in progress ends, which can take longer than
  that on a slow phone (see [The round driver](#the-round-driver)). Durable state is safe
  either way. On Android, a foreground service with a visible notification keeps the
  process running while a long vote is proved, if the app wants voting to continue in
  the background. Otherwise ask the voter to keep the app open until the vote is cast.
- **Shares while backgrounded.** Schedule a background task: `BGTaskScheduler`
  (`BGAppRefreshTask`) on iOS and `WorkManager` periodic work on Android, for example
  through Expo's `expo-background-task`. The system picks when it runs (on Android at
  most every 15 minutes, on iOS when it sees fit), which suits work that only has to
  happen before the round ends. In the task, open the wallet and voting, call
  `trackShares` for each round with shares pending, and close both. The task gets about
  30 seconds, which is usually enough for a pass. If shares are still pending near `voteEndTime`, a
  local notification asking the voter to open the app is the reliable fallback.

Proving is not suited to background tasks: keep it in the foreground.

## React Native example

A voting module for a React Native app: the recoverable hotkey with a cached copy, the
mnemonic only when needed, resuming rounds on start and foreground, one run per round at a
time, progress, share passes, cancellation and errors. The UI calls `vote` from a ballot
screen and shows `status`.

```ts
import { createLightClient, createWalletClient } from '@zcashlabs/zcash.js';
import type { LightClient, WalletClient } from '@zcashlabs/zcash.js';
import { createVoting } from '@zcashlabs/zcash.js-voting';
import type { Choice, RoundEvent, RoundReport, Voting } from '@zcashlabs/zcash.js-voting';

// In the app: `import * as SecureStore from 'expo-secure-store'` and `import { AppState } from 'react-native'`.
declare const SecureStore: {
  getItemAsync(key: string, options?: { keychainAccessible?: number }): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: { keychainAccessible?: number }): Promise<void>;
  deleteItemAsync(key: string, options?: { keychainAccessible?: number }): Promise<void>;
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: number;
};
declare const AppState: { addEventListener(type: 'change', listener: (state: string) => void): { remove(): void } };

const CONFIG = 'https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f';
const WALLET_ID = 'main';
// Everything the background share task reads (the round list, the hotkey copies) is stored
// after first unlock: it runs on a locked phone, where WHEN_UNLOCKED items cannot be read.
const secure = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
// A round_closed round is forgotten this long after the end time recorded when its vote
// was cast: a margin for a wrong clock, since the server's status is not signed.
const FORGET_AFTER_SECONDS = 30 * 24 * 60 * 60;
const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], b => parseInt(b, 16));

/** A round this wallet takes part in: the account, and the end time it had when the vote was cast. */
interface Joined { roundId: string; accountId: string; voteEndTime: number }

export class VotingSession {
  private foreground = new AbortController();
  /** The run in progress on each round: a new one waits for it, aborted or not. */
  private runs = new Map<string, Promise<void>>();
  private signerTokens = new Map<string, Promise<number>>();
  private constructor(readonly wallet: WalletClient, readonly light: LightClient, readonly voting: Voting,
    private readonly status: (text: string) => void, private readonly loadMnemonic: () => Promise<Uint8Array>) {}

  /**
   * Opens the wallet and voting, then resumes every round in progress while the app is in the
   * foreground. `loadMnemonic` returns the mnemonic as UTF-8 bytes, after asking the voter to unlock it.
   */
  static async open(endpoint: string, directory: string, storageKey: Uint8Array, status: (text: string) => void,
    loadMnemonic: () => Promise<Uint8Array>) {
    const wallet = await createWalletClient(endpoint, {
      network: 'testnet', storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: storageKey },
    });
    const light = await createLightClient(endpoint, { network: 'testnet' });
    const voting = await createVoting(wallet, { config: CONFIG, network: 'testnet', walletId: WALLET_ID });
    const session = new VotingSession(wallet, light, voting, status, loadMnemonic);
    const subscription = AppState.addEventListener('change', state => {
      // Only `background` stops the runs. A Face ID or keychain prompt makes iOS `inactive`
      // for a moment; aborting there would stop the vote the prompt was for.
      if (state === 'active') void session.resume();
      else if (state === 'background') session.foreground.abort();
    });
    session.close = async () => {
      subscription.remove();
      session.foreground.abort();
      await Promise.allSettled(session.runs.values());
      await voting.close();
      await wallet.close();
    };
    void session.resume();
    return session;
  }
  close = async () => {};

  /** Runs `work` on the round once the round's previous run has ended: two drivers never share a round. */
  private serialized(roundId: string, work: () => Promise<void>) {
    const run = (this.runs.get(roundId) ?? Promise.resolve()).then(work).catch(error => this.failed(error));
    this.runs.set(roundId, run);
    void run.finally(() => { if (this.runs.get(roundId) === run) this.runs.delete(roundId); });
    return run;
  }

  /** A signer token for the account, from the mnemonic: asked for once per app start, and only when needed. */
  private signerToken(accountId: string) {
    let token = this.signerTokens.get(accountId);
    if (!token) {
      token = (async () => {
        const mnemonic = await this.loadMnemonic();
        try { return await this.voting.signer(accountId, mnemonic); } finally { mnemonic.fill(0); }
      })();
      this.signerTokens.set(accountId, token);
      token.catch(() => this.signerTokens.delete(accountId));
    }
    return token;
  }

  /** The account's hotkey for the round: the cached copy, or derived again from the mnemonic and cached. */
  private async hotkey(roundId: string, accountId: string) {
    const key = `voting-hotkey.${WALLET_ID}.${accountId}.${roundId}`;
    const cached = await SecureStore.getItemAsync(key, secure);
    if (cached) return fromHex(cached);
    const signerToken = await this.signerToken(accountId);
    const { secret } = await this.voting.deriveHotkey(roundId, { accountId, signerToken });
    await SecureStore.setItemAsync(key, toHex(secret), secure); // a cache: deriving again gives the same hotkey
    return secret;
  }

  private async joined(): Promise<Joined[]> {
    return JSON.parse(await SecureStore.getItemAsync(`voting-rounds.${WALLET_ID}`, secure) ?? '[]') as Joined[];
  }
  private async remember(round: Joined | undefined, forget?: string) {
    const rounds = (await this.joined()).filter(r => r.roundId !== (round?.roundId ?? forget)).concat(round ? [round] : []);
    await SecureStore.setItemAsync(`voting-rounds.${WALLET_ID}`, JSON.stringify(rounds), secure);
  }

  private progress = (event: RoundEvent) => {
    if (event.kind === 'plan_refreshed') this.status(`${event.tally.completed_proposals} of ${event.tally.total_proposals} proposals cast`);
    else if (event.kind === 'step_progress' && event.progress.proof_progress != null) {
      this.status(`Proving… ${Math.round(event.progress.proof_progress * 100)}%`);
    }
  };

  /** From the ballot screen: records the choices, delegates the account and casts the vote. */
  vote(roundId: string, choices: readonly Choice[]) {
    return this.serialized(roundId, async () => {
      const signal = this.foreground.signal;
      const round = await this.voting.round(roundId, { signal });
      const [account] = await this.wallet.accounts.list();
      if (!account) throw Error('The wallet has no account');
      const accountId = account.id;
      await this.remember({ roundId, accountId, voteEndTime: round.voteEndTime });
      await this.voting.ballot(roundId, choices, { signal });
      const state = await this.light.getTreeState({ height: round.roundParams.snapshot_height, signal });
      await this.wallet.sync({ target: state.point });
      const input = { accountId, treeState: state.encoded, signal };
      if (!(await this.voting.eligibility(roundId, input)).eligible) return this.status('Not eligible in this round');
      await this.voting.setupBundles(roundId, input);
      const signerToken = await this.signerToken(accountId);   // signer() needs the mnemonic after every app start
      const hotkeySecret = await this.hotkey(roundId, accountId);
      const report = await this.voting.advance(roundId, { hotkeySecret, signal, onProgress: this.progress,
        delegation: { accountId, signerToken, treeState: state.encoded } });
      await this.after(roundId, accountId, report);
    });
  }

  /** On start and on every return to the foreground: drive each round until it needs the voter. */
  async resume() {
    if (this.foreground.signal.aborted) this.foreground = new AbortController();
    const signal = this.foreground.signal;
    await Promise.all((await this.joined()).map(joined => this.serialized(joined.roundId, async () => {
      const { roundId, accountId, voteEndTime } = joined;
      if (signal.aborted) return;
      const report = await this.voting.advance(roundId, { hotkeySecret: await this.hotkey(roundId, accountId), signal,
        onProgress: this.progress });
      // round_closed is the server's unsigned status (or the clock): forget the round only well after its end.
      if (report.quiescence.kind === 'round_closed' && Date.now() / 1000 > voteEndTime + FORGET_AFTER_SECONDS) {
        return this.forget(roundId, accountId);
      }
      await this.after(roundId, accountId, report);
    })));
  }

  private async forget(roundId: string, accountId: string) {
    await this.remember(undefined, roundId);
    await SecureStore.deleteItemAsync(`voting-hotkey.${WALLET_ID}.${accountId}.${roundId}`, secure);
  }

  private async after(roundId: string, accountId: string, report: RoundReport) {
    switch (report.quiescence.kind) {
      case 'background_share_work_only': this.trackShares(roundId); return this.status('Vote cast');
      case 'no_work_left': await this.forget(roundId, accountId); return this.status('Done');
      // Kept, with its hotkey: a dishonest server or a wrong clock can report an open round as closed.
      case 'round_closed': return this.status('The round has closed');
      case 'needs_ballot': case 'needs_bundle_setup': case 'needs_delegation_signatures':
        return this.status('Open the ballot to finish voting');
      case 'persisted_chain_terminal': return this.status('This round needs attention');
      default: return this.status(`Will retry (${report.quiescence.kind})`); // retried on the next resume
    }
  }

  /** Share passes while the app is in the foreground; a background task runs them otherwise. */
  private trackShares(roundId: string) {
    const signal = this.foreground.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener('abort', () => clearTimeout(timer));
    const pass = async () => {
      let delay: number | null = 60;
      try { delay = (await this.voting.trackShares(roundId, { signal })).next_delay_seconds; } catch { /* retry in a minute */ }
      if (delay !== null && !signal.aborted) timer = setTimeout(() => void pass(), delay * 1000);
    };
    void pass();
  }

  private failed(error: unknown) {
    const code = (error as { code?: string }).code;
    if (code === 'ABORTED' || code === 'CLOSED') return;          // left the foreground, or closing
    if (code === 'NOT_ELIGIBLE') return this.status('Not eligible in this round');
    if (code === 'SYNC_REQUIRED') return this.status('Syncing: will retry');
    if (code === 'TRANSPORT_ERROR' || code === 'RETRY_LATER') return this.status('Busy or offline: will retry');
    this.status(`Voting failed (${code ?? 'unknown'})`);
  }
}
```

`loadMnemonic` is the app's own: it reads the mnemonic from secure storage as UTF-8
bytes, for example `new TextEncoder().encode(await SecureStore.getItemAsync('mnemonic') ?? '')`
after asking the voter to unlock it; the session clears the bytes after `signer()`. It is
called only when a delegation needs a signer token or a hotkey's cached copy is gone, and
at most once per app start.

The session:

- aborts its runs only when the app goes to the `background`, never on `inactive`;
- deletes a hotkey's cached copy only on `no_work_left`, or once a `round_closed` round is
  30 days past the end time it had when the vote was cast: `round_closed` alone is the vote
  server's unsigned status or the device's clock;
- runs one `advance()` at a time per round: a resume waits for a run that was aborted but
  is still finishing its proof;
- stores the round list and hotkey copies with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, so a
  background task on a locked phone can read them.

In a background task (see [Delayed share work](#delayed-share-work)), open the wallet and
voting the same way, call `trackShares` for each stored round, and close both. It needs
neither the mnemonic nor a hotkey.

## Errors

Failures are `Error`s with a `code`:

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENT` | A bad option or input; the message names the field. |
| `TRANSPORT_ERROR` | A request failed, was redirected, returned an HTTP error or had no full response within 30 seconds; the message names the URL, with the original error as `cause`. Also the result when every dynamic config mirror fails to fetch. |
| `CONFIG_INVALID` | A static or dynamic config fails to decode or validate (an empty mirror or vote-server list included), or the static checksum does not match. The message carries the detail. |
| `PROTOCOL_MISMATCH` | A config version this build does not support, or a malformed engine result. From `resolveAnchor`: a PIR fleet that does not serve Ironwood, serves a malformed snapshot, an unsupported dataset version or no valid layout, or a tree state for another height. |
| `NETWORK_MISMATCH` | `options.network` is not the wallet's network; or, from `resolveAnchor`, the PIR fleet serves another network. |
| `RUNTIME_UNAVAILABLE` | The wallet does not run on a voting engine, the engine was built without voting, or `options.engine` is missing on Node or in a browser. From `createEngine`: no cross-origin isolation, an unbundled worker, a module that is not the voting engine, or an ABI mismatch. |
| `ASSET_UNAVAILABLE` | From `createEngine` in a browser: fetching `wasm` failed or returned an HTTP error; the message names the URL and status. |
| `ABORTED` | A `signal` aborted the call. |
| `CLOSED` | Voting, the wallet or the engine was closed, including a call that reached the voting database after its wallet closed it. |
| `NOT_ELIGIBLE` | From `setupBundles`: the account has no spendable notes at the snapshot, or not enough to reach the minimum voting weight. (`eligibility` resolves `{ eligible: false }` instead.) |
| `SYNC_REQUIRED` | From `eligibility`, `setupBundles` and delegation: the wallet is not scanned to the round's snapshot height. Sync it to the snapshot (`wallet.sync({ target })`, as in the delegation example), then call again. |
| `RETRY_LATER` | Retryable: the voting database is busy (SQLite busy or locked past its timeout), a bundle is locked by another run, or a PIR server is briefly unavailable. Nothing was lost; call again later. |
| `STORAGE_ERROR` | The voting database is encrypted with another key than the wallet's. From `createEngine` in a browser: the OPFS directory could not be opened. |
| `STORAGE_BUSY` | The voting database is open in another owner (another engine or process). |
| `RESOURCE_LIMIT` | The engine has too many calls or runtimes open; retry once some have finished. |
| `WORKER_CRASHED` | The WebAssembly engine aborted, during startup or later; create a new engine. |
| `RUNTIME_PANIC` | React Native: the native engine panicked during the call. Later calls on that wallet's runtime fail with `DOMAIN_INVALID`; close voting and the wallet, then open both again. |
| `DOMAIN_INVALID` | React Native: a call on a runtime that panicked earlier (see `RUNTIME_PANIC`). |
| `VOTING_FAILED` | Any other engine failure, for example from the voting database or the round driver. The message is the engine's text. |

The codes are the same on every platform. An engine failure with a code of its own that
is not in this table rejects with the documented code it means (or `VOTING_FAILED`), and
keeps the engine's code as `error.engineCode`, for diagnostics only.

`signer()` and `deriveHotkey()` run on the wallet's key authority, so they can also reject
with the wallet's own codes (see [Errors and cleanup](errors-lifecycle.md)):
`deriveHotkey()` rejects with `SIGNER_REQUIRED` for a token not bound to the account.

Known limitation: a wallet running on a different engine from `options.engine` is not
detected.

## Building a round

`createRoundBuilder({ engine, fetch })` covers what a round operator can do without
coordinator keys: resolve the snapshot anchor, describe the ballot, print the proposal
command and attest the round. `describeRound` takes `voteEndTime` in Unix **seconds**,
which must be in the future. Attesting needs the operator's own signing key: `secret` is
a 32-byte ed25519 secret key, and `eaPk` is the election key, either base64 as
`rounds()` returns it or a `Uint8Array`. See the [package README](https://github.com/zcashlabs/zcashjs/blob/main/packages/voting/README.md#building-a-round)
for the proposal shape and limits.

Creating a round on the vote chain needs coordinator approval, and publishing it to
wallets that pin Valar's static config needs one of Valar's keys. The builder prints the
dry-run command and never broadcasts.

## Trust

- The static config is pinned by its SHA-256 checksum (unless `allowUnpinnedConfig`
  is set), and each round's election key
  must be signed by a key it names.
- Vote-chain round metadata supplies the snapshot height and roots. A server
  advertising an election key the config did not sign is refused.
- A round's `status` and `voteEndTime` come from the vote server and are not signed by
  the config. A dishonest or faulty vote server can show an open round as closed, or a
  closed one as open (the chain itself still refuses a ballot after the round ends).
  `openRounds`, `ballot` and `advance`'s `round_closed` all rely on them. To be
  independent of one server, compare what several vote servers report, and never destroy
  anything on `round_closed` alone (see [The hotkey](#the-hotkey)).
- The hotkey secret is as sensitive as a mnemonic for the round. `deriveHotkey` derives it
  from the account's spending key, so the mnemonic recovers it; a copy the app caches, or
  a random one from `generateHotkey`, is the app's to keep. It goes to the engine as bytes,
  and the package clears its own copies after each call; clear yours when done.
- Requests carry no cookies or referrer. See [Network privacy](#network-privacy) for
  what servers can still link.

## Network privacy

Voting protects what a ballot says, not who sends it:

- Every server sees the device's IP address and the timing of its requests: the config
  host, the vote servers (the round, the round list, chain submissions), the helpers that
  receive vote shares, and the PIR servers. Requests from one address at one time can be
  linked to each other, and to the wallet's lightwalletd traffic from that address.
- Every request is sent with `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`:
  no cookies or HTTP authentication are sent or stored, so a cookie jar cannot link a
  device's helper posts to each other or to its other traffic. A `fetch` you pass must
  not add them back (on React Native, a client sharing the app's cookie store would).
- On React Native (checked in the sources of 0.79 and 0.88), `fetch` is `whatwg-fetch`
  over `XMLHttpRequest`, whose `withCredentials` defaults to `true`; `credentials: 'omit'`
  sets it to `false`. On Android, `NetworkingModule` then builds the request's OkHttp
  client with `CookieJar.NO_COOKIES`, so no cookie is sent or stored, redirects included
  (a custom `OkHttpClientFactory` interceptor that adds a `Cookie` header itself would
  bypass that). On iOS, the request has `HTTPShouldHandleCookies = NO`, but RN's redirect
  handler (`RCTHTTPRequestHandler`) sets the next request's headers to the shared cookie
  store's cookies for the redirect target whatever `withCredentials` says: **a redirect on
  iOS sends the app's shared cookies for the new URL**. The SDK's own default `fetch` gets
  this behaviour; a request without `credentials: 'omit'` (RN's default is
  `same-origin`, which leaves `withCredentials` on) uses the shared jar on both platforms.
- Redirects: RN follows them natively whatever `redirect` says, and its responses have no
  `redirected` flag. Voting refuses a response whose final URL differs from the one asked
  for, but only after the redirect was followed: by then the request, its headers and a
  307 or 308 POST body (a vote share, a chain submission) have reached the redirect
  target. The core SDK has the same limit (see [Light-client transports](platforms.md#light-client-transports)). A vote server or helper that
  redirects is misconfigured or hostile; the config's HTTPS URLs are the only defence.
- The staging dynamic config names a single PIR endpoint (`stage.pir.valargroup.org`),
  so that one server sees every PIR query from every voter (the queries hide which
  nullifiers are asked about, not who asks or when) and is a single point of failure for
  delegation. Two vote servers are named.
- The engine spreads helper shares over time on purpose; they are easier to link by
  timing when sent all at once or right after the vote is cast.
- To hide the address, pass a `fetch` that goes through Tor or a proxy you trust, and do
  the same for the wallet's lightwalletd and PIR traffic. A proxy sees what the servers
  see; it hides the address only from them. zcash.js has no built-in Tor support.
