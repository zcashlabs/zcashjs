# Coin-holder voting

`@zcashlabs/zcash.js-voting` adds shielded coin-holder voting to a wallet. It runs Valar
Group's [`zcash_voting`](https://github.com/valargroup/zcash_voting) (draft ZIPs 1198, 1200
and 1244): eligibility at a snapshot, delegation, ballots and the round driver. Voting
runs inside the wallet's own engine and uses the wallet database that engine already owns.
Delegation is signed by the wallet's key authority, so no spending key leaves the engine.

On React Native the engine performs the requests the round driver needs (vote chain,
helpers, vote-tree sync, PIR), and the package's own config, round and round-list
fetches, itself, off the JavaScript thread. On Node and in browsers,
and on React Native when you pass your own `fetch`, the package performs them with
`fetch`, passing request and response bodies as bytes.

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
| Node | `engine.wasm` (the voting engine for `wasm32-wasip1-threads`) in worker threads | In `@zcashlabs/zcash.js-voting-engine`, which the voting package installs |
| Browsers | The same `engine.wasm` in dedicated workers, files in OPFS | Needs a bundler and cross-origin isolation |
| React Native | `@zcashlabs/zcash.js-native-voting` (or `-native-voting-android`, `-native-voting-ios`), the voting build of the native library | See [React Native](#react-native) |

On Node and in browsers, the wallet does not use the SDK's bundled WebAssembly runtime.
It runs on the voting engine, passed as `runtime.engine`, with `native-filesystem` storage
whose paths are inside the engine's own file system.

## Start the engine on Node

`engine.wasm` (about 34 MB) ships in `@zcashlabs/zcash.js-voting-engine`, a dependency
that `@zcashlabs/zcash.js-voting` installs, and `createEngine` loads it from there by
default. It is a package of its own so that only the Node and browser engine imports it:
React Native resolves `@zcashlabs/zcash.js-voting` (and its `./engine` subpath) to modules
that never do, so a React Native bundle carries no `engine.wasm`. Its `build.json` records
the engine's SHA-256 and the `bindings/` revision it was built from.

```ts
import { createWalletClient } from '@zcashlabs/zcash.js';
import { createEngine } from '@zcashlabs/zcash.js-voting/engine';
import { createVoting, isVotingError } from '@zcashlabs/zcash.js-voting';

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
URL, a `Uint8Array` or an `ArrayBuffer`. The engine package exports the file's URL as
`wasm` (`import { wasm } from '@zcashlabs/zcash.js-voting-engine'`) and the file itself as
`@zcashlabs/zcash.js-voting-engine/engine.wasm`. If that package does not load (a broken
install) and no `wasm` is given, `createEngine` rejects with `ASSET_UNAVAILABLE`.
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
- **The engine module as an asset.** By default the engine imports
  `@zcashlabs/zcash.js-voting-engine`, which locates its `engine.wasm` with
  `new URL('./engine.wasm', import.meta.url)`, which webpack 5 and Vite emit
  as an asset. To serve it yourself, pass `wasm`: a URL, a `Response`, bytes or a compiled
  `WebAssembly.Module`. The file is exported as `@zcashlabs/zcash.js-voting-engine/engine.wasm`;
  with Vite you can `import wasm from '@zcashlabs/zcash.js-voting-engine/engine.wasm?url'`.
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
- `ASSET_UNAVAILABLE`: reading `wasm` failed (Node), or fetching it failed or returned an
  HTTP error (browsers; the status is `error.status`); or, on both hosts, no `wasm` was
  given and the engine package, `@zcashlabs/zcash.js-voting-engine`, did not load: a
  broken install.
- `STORAGE_ERROR`: the OPFS directory could not be opened.
- `WORKER_CRASHED`: an engine thread crashed during startup.

A `wasm` that is not WebAssembly at all rejects with `RUNTIME_UNAVAILABLE`, with the
platform's `CompileError` as `cause`.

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
import { createVoting, isVotingError } from '@zcashlabs/zcash.js-voting';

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

  The pin above is Valar's staging config, on testnet. No mainnet config is published
  yet, so mainnet voting is not available: `network: 'mainnet'` is accepted, but there is
  no production config to pin until a round operator publishes one. To pin another static
  config, take the SHA-256 of its exact bytes, after checking its contents:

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
- `fetch` replaces the global `fetch` for every request. On React Native the engine's own
  HTTP client performs every request (configs, rounds, the round list and the round
  driver's) unless you pass `fetch`; passing it sends them all through it, the driver's on
  the JavaScript thread. `signal` cancels only `createVoting`'s own config fetches; later
  calls take their own signal.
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
Every config and round request also has a fixed 30-second timeout, and fails with
`TRANSPORT_ERROR` without a full response by then. The driver's own requests (PIR, the
vote chain and helpers) each carry the deadline the driver gives them: up to 60 seconds
for a PIR request (`zcash_voting`'s `PIR_REQUEST_BUDGET`).

A round entry in the config that does not decode, or that no trusted key signed, is left
out of `rounds()`. `voting.skippedRounds()` lists it as
`{ roundId, reason: 'malformed' | 'unauthenticated', detail }`, and the other rounds stay
usable. `detail` says why, as far as the entry shows: for an unauthenticated round, a
legacy `auth_version` (only version 2, which binds the round to the PIR layout, is
accepted), signatures only by keys the static config does not trust, or no signature that
verifies. Valar's staging config skips 246 of its 549 rounds this way: 245 legacy
`auth_version` 1 entries and the malformed round of #160. A static or dynamic config that
fails to decode or validate, including one that lists no dynamic config URLs or no vote
servers, rejects `createVoting` with
`CONFIG_INVALID` (`error.cause` says why). One advertising versions this build does not
support rejects with `PROTOCOL_MISMATCH`.

`createVoting` tries the dynamic config mirrors in order and uses the first that fetches
and validates. When every mirror fails, it rejects with the last mirror's error:
`TRANSPORT_ERROR` if that mirror could not be fetched, `CONFIG_INVALID` or
`PROTOCOL_MISMATCH` if it was fetched but refused. `round()` asks every vote server at
once and uses the first, in config order, whose answer binds to the config; the others
that answer must agree with it on the proposals (see [Trust](#trust)). When none
answers, it rejects with the last server's error.

## Vote

```ts
import type { Voting } from '@zcashlabs/zcash.js-voting';

/** The first round still open for ballots: ACTIVE, with its end in the future. */
export async function openRound(voting: Voting) {
  const [open] = await voting.openRounds();      // the vote server's overview; each round bound to the signed config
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
  desktops, keyed by wallet, account and round. Load the copy on later runs, so voting does not
  need the mnemonic again; derive it again (and so ask for the mnemonic) when the copy is
  gone. A read that finds nothing is not proof that nothing was stored: on Android,
  expo-secure-store resolves `null` for an item it can no longer decrypt
  (`readJSONEncodedItem` in `SecureStoreModule.kt`, versions 14.2 and 58.0), because its
  Keystore key is gone or was replaced (the item is deleted then), or was permanently
  invalidated, and every item of one keychain service shares that key. For a derived
  hotkey that costs only a mnemonic prompt.
- Keep the copy readable only while the device is unlocked
  (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`): only the foreground uses it, since share passes
  (`trackShares`) need no hotkey. Delete it once `advance` reports `no_work_left`. Do not
  delete it on `round_closed` alone: that comes from the vote server's unsigned status or
  the device's clock (see [Trust](#trust)), so a dishonest server or a wrong clock could
  claim an open round is closed. Losing the copy now only costs another mnemonic prompt,
  but the round is still worth resuming until the chain is done with it.
- A round started with a hotkey from `generateHotkey()` (random, and not recoverable) must
  keep using that one: store it before anything uses it (before `setupBundles` and the
  first `advance`), load it on every later run, and never derive or generate another for
  that round. **Never take a missing random hotkey for a new round**: before generating
  one, ask the engine whether the round is already bound to a hotkey (`hotkeyBound` below).
  `advance(roundId)` without `hotkeySecret` drives only the work that needs no hotkey, and
  its report's `plan.hotkey_bound` is `true` once a delegation has gone past being
  prepared, or a vote or share exists. A bound round whose random hotkey is gone has lost
  it: report that to the voter, and never make another for the round, since the weight
  stays delegated to the lost one. Keep the round's other state; a share pass
  (`trackShares`) needs no hotkey.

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
import type { RoundReport, Voting } from '@zcashlabs/zcash.js-voting';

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
  const key = `voting-hotkey.${walletId}.${accountId}.${roundId}`;
  const cached = await store.get(key);
  if (cached) return fromHex(cached);
  const { secret } = await voting.deriveHotkey(roundId, { accountId, signerToken: await signerToken() });
  await store.set(key, toHex(secret)); // a cache: deriving again gives the same hotkey
  return secret;
}

/**
 * Only for a round started with `generateHotkey()`: whether the round already holds delegation,
 * vote or share state for a hotkey. A run without one drives only what needs none; a finalized
 * round is not driven (no plan) and takes nothing more.
 */
export async function hotkeyBound(voting: Voting, roundId: string) {
  const { quiescence, plan } = await voting.advance(roundId);
  return plan ? plan.hotkey_bound : quiescence.kind !== 'round_closed';
}
```

`signer()` binds the account's spending key in the engine, where it stays until
`voting.releaseSigner(token)`, `voting.close()` or the end of the engine. Release the token
as soon as the delegation's `advance()` has returned, and call `signer()` again when a
later step needs it (`deriveHotkey()`, or another delegation). Tokens never outlast the
wallet's open: after an app restart, delegating needs `signer()` again, and so the
mnemonic again. Load it from secure storage only when
the round needs a delegation (`needs_bundle_setup` or `needs_delegation_signatures`) or
the hotkey's cached copy is gone, pass it as bytes, and clear them after the call.

`round.status` is a `RoundStatus`: `PENDING` (4) while the key ceremony runs, `ACTIVE`
(1) while voting is open, `TALLYING` (2) after `voteEndTime`, `FINALIZED` (3) once
tallied, and `CEREMONY_FAILED` (5). `voteEndTime` is in Unix seconds. `ballot` rejects
with `INVALID_ARGUMENT` for an empty `choices` (skip a proposal with `option: null`
instead) or a round that no longer takes ballots.

Delegating the account's notes needs the account's ID, a signer token from its mnemonic,
and the tree state at the round's snapshot height. The wallet must be synced at least to
that height first: `eligibility`, `setupBundles` and delegation fail with `SYNC_REQUIRED`
otherwise. `wallet.sync({ target })` does that. If another sync pass is running, such as a
`watchSync` pass, it waits for that pass to finish and then runs its own.

```ts
import type { LightClient, WalletClient } from '@zcashlabs/zcash.js';
import type { Round, Voting } from '@zcashlabs/zcash.js-voting';

export async function delegate(wallet: WalletClient, light: LightClient, voting: Voting,
  roundId: string, round: Round, mnemonic: Uint8Array) {
  const [account] = await wallet.accounts.list();
  if (!account) throw Error('The wallet has no account');
  const accountId = account.id;                                  // the wallet's account UUID
  const height = round.roundParams.snapshot_height;              // the round's snapshot
  const state = await light.getTreeState({ height });
  await wallet.sync({ target: state.point });                    // scan at least to the snapshot
  const treeState = state.encoded;                               // TreeState protobuf bytes

  let signerToken: number;
  try { signerToken = await voting.signer(accountId, mnemonic); } finally { mnemonic.fill(0); }
  // The recoverable hotkey; cache it as "The hotkey" shows, so voting later needs no mnemonic.
  const { secret: hotkeySecret } = await voting.deriveHotkey(roundId, { accountId, signerToken });
  try {
    const eligibility = await voting.eligibility(roundId, { accountId, treeState });
    if (!eligibility.eligible) return undefined;                 // no eligible notes at the snapshot
    await voting.setupBundles(roundId, { accountId, treeState }); // the account's notes at the snapshot, in bundles
    return await voting.advance(roundId, {
      hotkeySecret,
      delegation: { accountId, signerToken, treeState },
    });
  } finally {
    await voting.releaseSigner(signerToken);                     // the spending key leaves the engine
  }
}
```

Close voting when the app is done with it: `await voting.close()`.

Round ids are 64 hex digits, as `rounds()` returns them. Any other `roundId`, and a round
the config doesn't authenticate (one `skippedRounds()` lists, say), fails with
`INVALID_ARGUMENT` before a request is made, so no vote server learns of it. A round
response that fails to bind to the config is not asked of the next vote server either:
only a failed request moves on to the next one.

`light` is a [light client](light-client.md) on the same network. Pass the `encoded`
bytes of the SDK's `TreeState`, not the object itself.

Byte inputs must be `Uint8Array`s: `hotkeySecret` (64 bytes) and `treeState` for
`eligibility`, `setupBundles` and `delegation`. A string, an object or another array
type fails with `INVALID_ARGUMENT` naming the field.

`eligibility` resolves `{ eligible: false }` with zero counts for an account with no
spendable notes at the snapshot, or whose notes do not reach the minimum voting weight;
`setupBundles` rejects with `NOT_ELIGIBLE` for it. `signer(accountId, mnemonic, passphrase?)` takes the
mnemonic and passphrase as UTF-8 `Uint8Array`s, like `accounts.import` and
`restoreSigner`; clear them after the call, as the example does. It also accepts
strings, but a string cannot be cleared, so pass bytes.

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
go on while it proves. It reads the wallet through read-only connections. It makes up to
`maxConcurrentRequests` network requests at once (default 16). Each request is answered
as soon as it settles, before its own deadline. Lower the limit only if the network
can't take that many parallel requests: the driver sends a vote's helper shares in
parallel, and a share answered after its deadline is retried.

On React Native the engine performs these requests itself, over HTTP/1.1 or HTTP/2 with
Mozilla's root certificates, the same set the native gRPC transport uses: device trust
settings, MDM and user-installed CAs and system proxies are ignored
([details](platforms.md#light-client-transports)); pass a `fetch` to go through the
platform's networking instead. Their bodies
(a PIR query is about 1.6 MB, a response up to 8 MiB) never reach the JavaScript thread,
and `advance` wakes only when the driver reports progress or ends. With your own `fetch`,
or on Node and in browsers, the package performs each request with `fetch`, and the
bodies cross between the engine and JavaScript as bytes.

The driver judges the round's phase by the system clock. `nowSeconds` (Unix seconds)
replaces that clock for one run, for tests that drive a round through its phases; omit
it otherwise.

Pass `signal` to stop a run:

```ts
import type { Voting } from '@zcashlabs/zcash.js-voting';

export function advanceUntilStopped(voting: Voting, roundId: string, hotkeySecret: Uint8Array) {
  const controller = new AbortController();
  const run = voting.advance(roundId, { hotkeySecret, signal: controller.signal });
  return { run, stop: () => controller.abort() }; // run rejects with ABORTED at once
}
```

Stopping cancels the driver in the engine, and `advance` rejects with `ABORTED` at once,
even in the middle of a proof:

- Requests in flight are aborted (through their `fetch` signal, or by the engine on
  React Native), and the driver never sends another.
- The driver stops at its next checkpoint: between proofs, between steps, and in any
  wait. A proof already running can't be interrupted (`zcash_voting` has no way to stop
  the prover). The engine lets it finish on its own thread and saves it, and the driver
  stops after that. `advance` doesn't wait for this.
- The next `advance()` on the same voting instance continues from that proof instead of
  proving it again. If the proof is still running when that call starts, the call waits
  for it to be saved first.
- A proof the driver starts after the stop is discarded, not saved. (In a combined
  delegation-and-vote step, a vote proof can start right after the delegation proof,
  before the driver sees the stop.)
- If the process ends before a proof is saved (the OS suspends or kills the app), that
  proof is lost and the next run proves it again. Everything saved before it is safe.

Closing the wallet while a run is in progress cancels the driver the same way.
`wallet.close()` waits at most 10 seconds for the driver to stop. That covers a proof on a
desktop, but not on a phone, where a proof takes several times longer. A proof still
running then is not saved on an encrypted wallet (the engine writes the encrypted voting
database only while the wallet's keys are loaded), and the next run proves it again. To
keep it, stop the runs and `await voting.whenProofsSaved()` before closing the wallet.
The wallet's close has to stay short: past 30 seconds it fails with `TIMEOUT`, and after a
reload the reopened wallet waits only 30 seconds for the old runtime's directory.

`voting.close()` stops every running `advance()`; those calls reject with `CLOSED`. It
waits for every call in flight to end (a stopped `advance()` ends at once), releases the
`signer()` tokens still held, then closes the voting database. It doesn't wait for a proof
in progress. The engine keeps the database open until that proof is saved, then closes
it. `await voting.whenProofsSaved()` resolves once every proof a stopped run left running
is saved, before or after `close()`; await it before closing the wallet (its `signal`
stops the wait, not the proof). Calls still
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
| `round_closed` | Voting has ended (status past `ACTIVE`, or `voteEndTime` reached); `unmet` is what the driver would otherwise have asked for. | Stop asking the voter. Keep calling `trackShares()` until vote end while shares are unconfirmed. Keep the round and its hotkey: the status is the vote server's, unsigned (see [The hotkey](#the-hotkey)). |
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
    case 'no_work_left': case 'round_closed': return 'done'; // round_closed: keep its hotkey (see "The hotkey")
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
staggered times so a vote cannot be linked to its shares by timing. Apart from one share a
round sent at once, each share's time is drawn at random from up to 7 days later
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
resent. Every delayed share is due before the last-moment window, so make sure one pass
runs inside that window: in the last hours before `voteEndTime` (at most six, less for a
short round).

On React Native:

- **Foreground.** Listen to `AppState`. On `active`, run the resume loop and start the
  share timer for each round that needs it. On `background`, abort both: `advance()`
  rejects with `ABORTED` at once, and the next resume continues from the last saved step.
  Ignore `inactive`: a Face ID or keychain prompt (unlocking the mnemonic, say), a call or
  Control Center makes iOS `inactive` for a moment, and aborting there would stop the vote
  the prompt was for. The [wallet module](react-native-wallet.md#foreground-and-background)
  does the same, and closes the wallet only on `background`. Wait for an aborted run to end
  before resuming that round, so two drivers never run on one round.
- **Don't start a proof on the way out.** The driver checks for a stop before each
  proof, so aborting on `background` keeps it from starting a proof that the OS would cut
  off. Don't call `advance()` (or `resume()`) unless `AppState.currentState` is
  `active`, and not from a background task (see below).
- **Leaving the foreground mid-proof.** Aborting doesn't wait for the proof in progress:
  it finishes on the engine's own thread and is saved if the process keeps running long
  enough, and if the wallet is still open (closing it waits only 10 seconds). So close the
  wallet only after `await voting.whenProofsSaved()`, as the
  [example](#react-native-example) does. The OS suspends the app within seconds (iOS) or
  may stop it later (Android). A suspended app's proof and wait go on when it returns,
  and the wallet closes then.
  On iOS, `UIApplication.beginBackgroundTask` buys about 30 seconds, and
  `UIApplication.backgroundTimeRemaining` says how much is left. Both need a small native
  module; React Native doesn't expose them. If the app has one, start a background task
  when it aborts, and end it once `whenProofsSaved()` resolves (the wallet has closed), or
  from the task's expiration handler. If the proof doesn't finish, it is proved again on
  the next resume. Durable state is safe either way.
- **Gate long runs on time.** Before starting `advance()` where the app may not stay in
  the foreground (a reminder notification that opens it, say), check that the time left
  covers a proof on the device: a delegation proof per bundle, then a vote proof per
  bundle and proposal ([Proof cost](#proof-cost); measure on the phones you support, since
  phone timings aren't published here). Otherwise ask the voter to keep the app open
  until the vote is cast. On Android, a foreground service with a visible notification
  keeps the process running while a long vote is proved, if the app wants voting to
  continue in the background.
- **Shares while backgrounded.** Schedule a background task: `BGTaskScheduler` on iOS and
  `WorkManager` periodic work on Android, for example through Expo's
  `expo-background-task`, which submits a `BGProcessingTaskRequest` on iOS (see
  [background passes](platforms.md#background-passes-expo-background-task)). The system
  picks when it runs (on Android at most every 15 minutes, on iOS when it sees fit), which
  suits work that only has to happen before the round ends. In the task, open the wallet
  and voting, call `trackShares` for each round with shares pending, and close both. iOS
  decides how long the task may run and can end it at any time, so give the pass a time
  limit through its `signal`; an unfinished pass continues in the next one. If shares are
  still pending near `voteEndTime`, a local notification asking the voter to open the app
  is the reliable fallback.

Proving is not suited to background tasks: keep it in the foreground.

## React Native example

A voting module for a React Native app: the recoverable hotkey with a cached copy, the
mnemonic only when needed, resuming rounds on start and foreground, one run per round at a
time, progress, share passes, cancellation and errors. The UI calls `vote` from a ballot
screen and shows `status`.

It runs on the wallet that the [wallet module](react-native-wallet.md#wallet-module)
(`MobileWallet`) opens, with its storage key and `proving`, and never opens the wallet
itself: a second open of the same directory fails with `STORAGE_BUSY`. Through
`MobileWallet.use()` it opens voting after each open of the wallet, and closes voting
before each close, so voting stops when the app goes to the background and resumes when
it returns.

```ts react-native
import { createLightClient, isZcashError } from '@zcashlabs/zcash.js';
import type { LightClient, WalletClient } from '@zcashlabs/zcash.js';
import { createVoting, isVotingError } from '@zcashlabs/zcash.js-voting';
import type { Choice, RoundEvent, RoundReport, Voting } from '@zcashlabs/zcash.js-voting';

// In the app: `import * as SecureStore from 'expo-secure-store'`. Hermes provides TextEncoder.
interface SecureStoreOptions { keychainAccessible?: number; requireAuthentication?: boolean; authenticationPrompt?: string }
declare const SecureStore: {
  getItemAsync(key: string, options?: SecureStoreOptions): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: SecureStoreOptions): Promise<void>;
  deleteItemAsync(key: string, options?: SecureStoreOptions): Promise<void>;
  canUseBiometricAuthentication(): boolean;
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: number;
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: number;
};
declare class TextEncoder { encode(input?: string): Uint8Array }
// From the wallet module: `import type { MobileWallet, WalletUser } from './wallet'`.
interface WalletUser { opened(wallet: WalletClient): void; closing(): Promise<void> }
interface MobileWallet { readonly current: WalletClient | null; use(user: WalletUser): () => void }

const CONFIG = 'https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f';
const WALLET_ID = 'main';
// The rounds list: the background share task reads it on a locked phone, where WHEN_UNLOCKED items are unreadable.
const roundsOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
// Hotkey copies: only the foreground uses them (share passes need no hotkey), so only while unlocked.
const hotkeyOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
// A round_closed round is forgotten this long after the end time recorded when its vote
// was cast: a margin for a wrong clock, since the server's status is not signed.
const FORGET_AFTER_SECONDS = 30 * 24 * 60 * 60;
const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], b => parseInt(b, 16));

/** A round this wallet takes part in: the account, and the end time it had when the vote was cast. */
interface Joined { roundId: string; accountId: string; voteEndTime: number }

export class VotingSession {
  private foreground = new AbortController();
  private open: { wallet: WalletClient; voting: Promise<Voting> } | null = null;
  /** The run in progress on each round: a new one waits for it, aborted or not. */
  private runs = new Map<string, Promise<void>>();
  /** Signer tokens of this open of the wallet: released after each delegation, and by voting.close(). */
  private signerTokens = new Map<string, Promise<number>>();
  /** Rounds with a share timer running in the foreground: one each. */
  private tracking = new Set<string>();
  private readonly release: () => void;
  private constructor(mobileWallet: MobileWallet, readonly light: LightClient,
    private readonly status: (text: string) => void, private readonly loadMnemonic: () => Promise<Uint8Array>) {
    this.release = mobileWallet.use({ opened: wallet => this.opened(wallet), closing: () => this.closing() });
  }

  /**
   * Voting on the wallet module's wallet: it follows the wallet's opens and closes. `loadMnemonic`
   * returns the mnemonic as UTF-8 bytes, after asking the voter to unlock it.
   */
  static async start(mobileWallet: MobileWallet, endpoint: string, status: (text: string) => void,
    mnemonic: () => Promise<Uint8Array> = loadMnemonic) {
    return new VotingSession(mobileWallet, await createLightClient(endpoint, { network: 'testnet' }), status, mnemonic);
  }

  async close() {
    this.release();
    await this.closing();
  }

  /** After each open of the wallet (start, return to the foreground): opens voting and resumes every round. */
  private opened(wallet: WalletClient) {
    this.foreground = new AbortController();
    this.connect(wallet, this.foreground.signal);
  }

  /** Opens voting, then resumes every round. Offline, it tries again every 30 s until the wallet closes. */
  private connect(wallet: WalletClient, signal: AbortSignal) {
    const voting = createVoting(wallet, { config: CONFIG, network: 'testnet', walletId: WALLET_ID });
    this.open = { wallet, voting };
    voting.then(() => { if (this.open?.voting === voting) void this.resume(); }, async error => {
      await this.failed(null, error).catch(() => this.status('Voting could not open'));
      if (this.open?.voting !== voting || signal.aborted) return;   // closed meanwhile
      if (!isVotingError(error) || error.code !== 'TRANSPORT_ERROR') return; // the next foreground tries again
      const timer = setTimeout(() => this.connect(wallet, signal), 30_000);
      signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    });
  }

  /**
   * Before each close of the wallet (background, stop): stops the runs, closes voting, and waits for a
   * proof in progress to be saved, so that the wallet closes only then. The wallet module closes on
   * `background` only, never on `inactive`, so a Face ID prompt does not stop a vote.
   */
  private async closing() {
    const open = this.open;
    this.open = null;
    this.foreground.abort();               // advance() stops; the next resume continues from the last saved step
    this.signerTokens.clear();             // voting.close() releases them
    const voting = await open?.voting.catch(() => undefined);
    await voting?.close();                 // waits for calls in flight, and releases the signer tokens
    // A proof the abort left running is saved only while the wallet is open (closing it waits 10 s, less
    // than a proof on a phone). On iOS the app is suspended meanwhile; the proof and this wait go on on return.
    await voting?.whenProofsSaved();
  }

  private async session() {
    const open = this.open;
    if (!open) throw Object.assign(Error('The wallet is closed'), { code: 'CLOSED' });
    return { wallet: open.wallet, voting: await open.voting };
  }

  /** Runs `work` on the round once the round's previous run has ended: two drivers never share a round. */
  private serialized(roundId: string, work: () => Promise<void>) {
    const run = (this.runs.get(roundId) ?? Promise.resolve()).then(work).catch(error => this.failed(roundId, error));
    this.runs.set(roundId, run);
    void run.finally(() => { if (this.runs.get(roundId) === run) this.runs.delete(roundId); });
    return run;
  }

  /** A signer token for the account, from the mnemonic: asked for once per open of the wallet, and only when needed. */
  private signerToken(voting: Voting, accountId: string) {
    let token = this.signerTokens.get(accountId);
    if (!token) {
      token = (async () => {
        const mnemonic = await this.loadMnemonic();
        try { return await voting.signer(accountId, mnemonic); } finally { mnemonic.fill(0); }
      })();
      this.signerTokens.set(accountId, token);
      token.catch(() => this.signerTokens.delete(accountId));
    }
    return token;
  }

  /**
   * The account's hotkey for the round: the cached copy, or derived again from the mnemonic and cached.
   * A missing copy (never stored, or on Android no longer readable) costs a mnemonic prompt, never the vote.
   */
  private async hotkey(voting: Voting, roundId: string, accountId: string) {
    const key = `voting-hotkey.${WALLET_ID}.${accountId}.${roundId}`;
    const cached = await SecureStore.getItemAsync(key, hotkeyOptions);
    if (cached) return fromHex(cached);
    const signerToken = await this.signerToken(voting, accountId);
    const { secret } = await voting.deriveHotkey(roundId, { accountId, signerToken });
    await SecureStore.setItemAsync(key, toHex(secret), hotkeyOptions); // a cache: deriving again gives the same hotkey
    return secret;
  }

  /** Rounds this wallet takes part in, kept so a restart can resume them. */
  private async joined(): Promise<Joined[]> {
    const stored = await SecureStore.getItemAsync(`voting-rounds.${WALLET_ID}`, roundsOptions);
    if (stored !== null) return JSON.parse(stored) as Joined[];
    // Never stored, or (Android) stored but no longer readable: rebuilt from the voting database, never
    // started from [], which remember() would then store over the rounds still in progress.
    const { wallet, voting } = await this.session();
    const [account] = await wallet.accounts.list();
    if (!account) return [];
    const rounds: Joined[] = [];
    for (const { roundId, round } of await voting.openRounds()) {
      const { quiescence, plan } = await voting.advance(roundId); // plan: absent for a finalized round
      if (plan?.hotkey_bound || quiescence.kind !== 'needs_ballot') {
        rounds.push({ roundId, accountId: account.id, voteEndTime: round.voteEndTime });
      }
    }
    return rounds;
  }
  private saved: Promise<unknown> = Promise.resolve();
  /** Changes the stored rounds, one change at a time (concurrent ones would drop each other's): the list before. */
  private change(edit: (rounds: Joined[]) => Joined[]) {
    const change = this.saved.then(async () => {
      const rounds = await this.joined();
      await SecureStore.setItemAsync(`voting-rounds.${WALLET_ID}`, JSON.stringify(edit(rounds)), roundsOptions);
      return rounds;
    });
    this.saved = change.catch(() => {});
    return change;
  }
  private remember(round: Joined) {
    return this.change(rounds => rounds.filter(r => r.roundId !== round.roundId).concat([round]));
  }
  /** Forgets a round that is over for this wallet, with its hotkey's cached copy. */
  private async forget(roundId: string) {
    const before = await this.change(rounds => rounds.filter(r => r.roundId !== roundId));
    for (const { accountId } of before.filter(r => r.roundId === roundId)) {
      await SecureStore.deleteItemAsync(`voting-hotkey.${WALLET_ID}.${accountId}.${roundId}`, hotkeyOptions);
    }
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
      const { wallet, voting } = await this.session();
      const round = await voting.round(roundId, { signal });
      const [account] = await wallet.accounts.list();
      if (!account) throw Error('The wallet has no account');
      const accountId = account.id;
      await this.remember({ roundId, accountId, voteEndTime: round.voteEndTime });
      await voting.ballot(roundId, choices, { signal });
      const state = await this.light.getTreeState({ height: round.roundParams.snapshot_height, signal });
      // Waits for a running watchSync pass, then scans to the snapshot in a pass of its own.
      const synced = await wallet.sync({ target: state.point, signal });
      if (!synced.targetReached) return this.status('Sync stopped: open the ballot again');
      const input = { accountId, treeState: state.encoded, signal };
      if (!(await voting.eligibility(roundId, input)).eligible) {
        await this.forget(roundId);                         // nothing was delegated: never resumed
        return this.status('Not eligible in this round');
      }
      await voting.setupBundles(roundId, input);
      const signerToken = await this.signerToken(voting, accountId); // signer() needs the mnemonic after every open
      const hotkeySecret = await this.hotkey(voting, roundId, accountId);
      let report: RoundReport;
      try {
        report = await voting.advance(roundId, { hotkeySecret, signal, onProgress: this.progress,
          delegation: { accountId, signerToken, treeState: state.encoded } });
      } finally {
        // The account's spending key leaves the engine once the delegation's run has returned.
        if (this.signerTokens.get(accountId) !== undefined) {
          this.signerTokens.delete(accountId);
          await voting.releaseSigner(signerToken).catch(() => {}); // closed meanwhile: close() released it
        }
      }
      await this.after(roundId, report);
    });
  }

  /** On each open of the wallet: drive each round, one after another, until it needs the voter. */
  private async resume() {
    const signal = this.foreground.signal;
    let rounds: Joined[];
    try { rounds = await this.joined(); } catch (error) { return this.failed(null, error); } // a rebuild needs voting
    for (const { roundId, accountId, voteEndTime } of rounds) {
      await this.serialized(roundId, async () => {
        if (signal.aborted) return;
        const { voting } = await this.session();
        const report = await voting.advance(roundId, { hotkeySecret: await this.hotkey(voting, roundId, accountId), signal,
          onProgress: this.progress });
        // round_closed is the server's unsigned status (or the clock): forget the round only well after its end.
        if (report.quiescence.kind === 'round_closed' && Date.now() / 1000 > voteEndTime + FORGET_AFTER_SECONDS) {
          return this.forget(roundId);
        }
        await this.after(roundId, report);
      });
    }
  }

  private async after(roundId: string, report: RoundReport) {
    switch (report.quiescence.kind) {
      case 'background_share_work_only': this.trackShares(roundId); return this.status('Vote cast');
      case 'no_work_left': await this.forget(roundId); return this.status('Done');
      // Kept, with its hotkey: a dishonest server or a wrong clock can report an open round as closed.
      case 'round_closed': return this.status('The round has closed');
      case 'needs_ballot': case 'needs_bundle_setup': case 'needs_delegation_signatures':
        return this.status('Open the ballot to finish voting');
      case 'persisted_chain_terminal': return this.status('This round needs attention');
      default: return this.status(`Will retry (${report.quiescence.kind})`); // retried on the next resume
    }
  }

  /** Share passes while the app is in the foreground, one timer per round; a background task runs them otherwise. */
  private trackShares(roundId: string) {
    if (this.tracking.has(roundId)) return;
    this.tracking.add(roundId);
    const signal = this.foreground.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener('abort', () => { if (timer !== undefined) clearTimeout(timer); this.tracking.delete(roundId); });
    const pass = async () => {
      let delay: number | null = 60;
      try {
        delay = (await (await this.session()).voting.trackShares(roundId, { signal })).next_delay_seconds;
      } catch { /* retry in a minute; a close aborts the signal */ }
      if (delay !== null && !signal.aborted) timer = setTimeout(() => void pass(), delay * 1000);
      else this.tracking.delete(roundId);
    };
    void pass();
  }

  /** roundId is null when opening voting failed. */
  private async failed(roundId: string | null, error: unknown) {
    const code = (error as { code?: unknown }).code;
    // Left the foreground, or closing: from the wallet, voting, or session() once the wallet closed.
    if (code === 'ABORTED' || code === 'CLOSED') return;
    // Offline, from voting or the light client (getTreeState is a ZcashError): opening voting retries; a vote does not.
    if ((isVotingError(error) || isZcashError(error)) && error.code === 'TRANSPORT_ERROR') {
      return this.status(roundId === null ? 'Offline: voting opens when back online' : 'Offline: try again when back online');
    }
    if (isZcashError(error)) return this.status(`Wallet error (${error.code})`);   // sync, tree state
    if (!isVotingError(error)) throw error;                       // the app's own error, for its caller
    if (error.code === 'NOT_ELIGIBLE') {                          // from setupBundles: nothing was delegated
      if (roundId !== null) await this.forget(roundId).catch(() => {});
      return this.status('Not eligible in this round');
    }
    this.status(`Voting failed (${error.code})`);
  }
}

/**
 * The mnemonic as UTF-8 bytes, for signer(), which the session clears after the call: the phrase the
 * wallet module stores, under its key and with its options (behind biometrics where the device has them).
 */
export async function loadMnemonic(): Promise<Uint8Array> {
  // expo-secure-store returns a string, which cannot be cleared: keep it to this call.
  const words = await SecureStore.getItemAsync('zcash.mnemonic', {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    requireAuthentication: SecureStore.canUseBiometricAuthentication(),
    authenticationPrompt: 'Unlock your wallet to vote',
  });
  if (words === null) throw Error('No mnemonic is stored');
  return new TextEncoder().encode(words);
}

/**
 * The background task's handler (expo-background-task, so BGTaskScheduler or WorkManager): a cold
 * start, maybe on a locked phone. One share pass for each stored round, then voting and the wallet
 * closed. It needs neither the mnemonic nor a hotkey, and proves nothing. `openWallet` opens the
 * wallet as the wallet module's background task does, with the storage key and `proving`.
 */
export async function backgroundShares(mobileWallet: MobileWallet, openWallet: () => Promise<WalletClient>) {
  if (mobileWallet.current !== null) return;                  // the app has it open: its own timers run the passes
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), 25_000);     // the task gets about 30 seconds
  try {
    const taskWallet = await openWallet();
    try {
      const voting = await createVoting(taskWallet, { config: CONFIG, network: 'testnet', walletId: WALLET_ID, signal: budget.signal });
      try {
        const rounds = JSON.parse(await SecureStore.getItemAsync(`voting-rounds.${WALLET_ID}`, roundsOptions) ?? '[]') as Joined[];
        for (const { roundId } of rounds) {
          if (budget.signal.aborted) break;
          try { await voting.trackShares(roundId, { signal: budget.signal }); } catch { /* the next task or the app retries */ }
        }
      } finally { await voting.close(); }
    } finally { await taskWallet.close(); }
  } finally { clearTimeout(timer); }
}
```

Start it once the wallet module exists: `await VotingSession.start(mobileWallet, ENDPOINT, setStatus)`.

Opening voting fetches its configs. When that fails with `TRANSPORT_ERROR` (offline, say),
the session shows "Offline: voting opens when back online" and tries again every 30
seconds while the wallet is open, then resumes every round. Other failures to open wait for
the next return to the foreground. A `vote` that fails with `TRANSPORT_ERROR`, or meets
voting not open yet, is not retried: the voter opens the ballot again once online. That
holds for the light client's `TRANSPORT_ERROR` too (`getTreeState` offline, a `ZcashError`),
so `failed` checks the code before it tells wallet errors from voting errors.

`loadMnemonic` reads the mnemonic the wallet module stores (`zcash.mnemonic`, with the
same options, so behind biometrics where the device has them) as UTF-8 bytes, and refuses
a missing one rather than passing an empty mnemonic. An app that stores the phrase
elsewhere passes its own reader to `start`. The session clears the bytes after `signer()`. It calls it only
when a delegation needs a signer token or a hotkey's cached copy is gone, and at most once
per open of the wallet: signer tokens end when the wallet closes.

The session:

- follows the wallet module: it stops its runs when the wallet closes, which happens on
  `background` and never on `inactive`, so a Face ID prompt for the mnemonic does not stop
  the vote it is for;
- derives each round's hotkey (`deriveHotkey`) and caches a copy, keyed by wallet, account
  and round. `SecureStore.getItemAsync` resolving `null` is not proof that an item was
  never written (see [The hotkey](#the-hotkey)): a missing copy is derived again, at the
  cost of a mnemonic prompt;
- deletes a hotkey's cached copy only on `no_work_left`, or once a `round_closed` round is
  30 days past the end time it had when the vote was cast: `round_closed` alone is the vote
  server's unsigned status or the device's clock;
- runs one `advance()` at a time per round: a vote waits for a resume still running on the
  same round, and the reverse;
- rebuilds a missing rounds list from the voting database: every open round holding a
  ballot or more. Rounds past `voteEndTime` are left out, since `openRounds()` lists only
  rounds still taking ballots; the app can no longer act on those anyway. Each rebuild runs
  `advance` once per open round, without a hotkey;
- stores the round list with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, so a background task
  on a locked phone can read it, and hotkey copies with `WHEN_UNLOCKED_THIS_DEVICE_ONLY`:
  only the foreground uses them, since share passes need no hotkey. A copy that does not
  move to a new device is derived again there.

`failed` ignores `ABORTED` and `CLOSED` first, from whichever side: the wallet module
closing the wallet ends the runs that way, as does `session()` between a close and the next
open.

`wallet.sync({ target })` scans to the round's snapshot. While `watchSync` (the wallet
module's) has a pass running, the targeted sync waits for that pass to finish and then runs
its own; it does not fail with `STORAGE_BUSY`. Its `signal`, or the wallet closing, ends the
wait with `ABORTED`.

`backgroundShares` is the background task's handler (see
[Delayed share work](#delayed-share-work)). It skips the pass while the app has the wallet
open (`mobileWallet.current !== null`). Otherwise it opens the wallet as the wallet module's
[background task](react-native-wallet.md#background-tasks) does, with the storage key and
`proving`, then voting on it, calls `trackShares` for each stored round, and closes voting,
then the wallet. Register it with `expo-background-task` (`TaskManager.defineTask` at the
top level of the app's entry file, then `BackgroundTask.registerTaskAsync`).

`VotingSession` runs in this repository's tests, offline, together with the wallet module,
against the voting build of the native library in a simulated React Native environment
(`tests/react-native/guide-modules.check.js`).

## Errors

Every failure from `@zcashlabs/zcash.js-voting` and its engines is a `VotingError`: an
`Error` with `name` `'VotingError'` and a `code`. The package exports the type, and the
codes in the table below as the `VotingErrorCode` union for an exhaustive `switch`. Test
for one with `isVotingError`, as `isZcashError` does for the SDK's errors (an SDK `ZcashError` is not a `VotingError`, and the
reverse). Like the SDK's, the message is fixed package text: it never contains a URL, a
path, server or engine text, or a secret, so it can go to telemetry. Text from elsewhere,
such as the platform's `fetch` error (which may name the URL) or the engine's own message,
is in `error.cause`, for diagnostics only: keep it out of telemetry. Branch on `code`;
message wording is not a stable API.

```ts
import { isVotingError } from '@zcashlabs/zcash.js-voting';

export async function attemptVoting<T>(work: () => Promise<T>) {
  try {
    return { ok: true as const, value: await work() };
  } catch (error) {
    if (!isVotingError(error)) throw error;
    return { ok: false as const, code: error.code, engineCode: error.engineCode };
  }
}
```

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENT` | A bad option or input; the message names the field. |
| `TRANSPORT_ERROR` | A request failed, was redirected, returned an HTTP error (its status is `error.status`) or had no full response within 30 seconds. The original error is the `cause`. Also the result when every dynamic config mirror fails to fetch. |
| `CONFIG_INVALID` | A static or dynamic config fails to decode or validate (an empty mirror or vote-server list included), or the static checksum does not match. The engine's detail is in `error.cause`. |
| `PROTOCOL_MISMATCH` | A config version this build does not support, or a malformed engine result. From `resolveAnchor`: a PIR fleet that does not serve Ironwood, serves a malformed snapshot, an unsupported dataset version or no valid layout, or a tree state for another height. |
| `NETWORK_MISMATCH` | `options.network` is not the wallet's network; or, from `resolveAnchor`, the PIR fleet serves another network. |
| `RUNTIME_UNAVAILABLE` | The wallet does not run on a voting engine, the engine was built without voting, or `options.engine` is missing on Node or in a browser. From `createEngine`: no cross-origin isolation, an unbundled worker, a module that is not the voting engine, or an ABI mismatch. |
| `ASSET_UNAVAILABLE` | From `createEngine`: reading `wasm` failed (Node), or fetching it failed or returned an HTTP error (browsers; the status is `error.status`). On both hosts: no `wasm` was given and the engine package, `@zcashlabs/zcash.js-voting-engine`, did not load: a broken install. |
| `ABORTED` | A `signal` aborted the call. |
| `CLOSED` | Voting, the wallet or the engine was closed, including a call that reached the voting database after its wallet closed it. |
| `SYNC_REQUIRED` | From `eligibility`, `setupBundles` and delegation: the wallet is not scanned to the round's snapshot height. Sync it to the snapshot (`wallet.sync({ target })`, as in the delegation example), then call again. |
| `RETRY_LATER` | Retryable: the voting database is busy (SQLite busy or locked past its timeout), a bundle is locked by another run, or a PIR server is briefly unavailable. Nothing was lost; call again later. |
| `NOT_ELIGIBLE` | From `setupBundles`: the account has no spendable notes at the snapshot, or not enough to reach the minimum voting weight. (`eligibility` resolves `{ eligible: false }` instead.) |
| `STORAGE_ERROR` | The voting database is encrypted with another key than the wallet's. From `createEngine` in a browser: the OPFS directory could not be opened. |
| `STORAGE_BUSY` | The voting database is open in another owner (another engine or process). |
| `RESOURCE_LIMIT` | The engine has too many calls or runtimes open; retry once some have finished. |
| `WORKER_CRASHED` | The WebAssembly engine aborted, during startup or later; create a new engine. |
| `RUNTIME_PANIC` | React Native: the native engine panicked during the call. Later calls on that wallet's runtime fail with `DOMAIN_INVALID`; close voting and the wallet, then open both again. |
| `DOMAIN_INVALID` | React Native: a call on a runtime that panicked earlier (see `RUNTIME_PANIC`). |
| `SERVERS_DISAGREE` | From `round()`, `ballot()` and every call that fetches the round: two configured vote servers that answered describe the round's proposals differently (ids, titles, option labels, their order or count). No ballot can be cast until they agree. `error.cause` names the two servers. See [Trust](#trust). |
| `VOTING_FAILED` | Any other engine failure, for example from the voting database or the round driver. The engine's text is in `error.cause`. |

The codes are the same on every platform. An engine failure with a code of its own that
is not in this table rejects with the documented code it means (or `VOTING_FAILED`), and
keeps the engine's code as `error.engineCode`, for diagnostics only.

`signer()` and `deriveHotkey()` run on the wallet's key authority, so they can also reject
with the wallet's own codes (see [Errors and cleanup](errors-lifecycle.md)), still as a
`VotingError` with a fixed message: `deriveHotkey()` rejects with `SIGNER_REQUIRED` for a
token not bound to the account, and with `STALE_HANDLE` for one whose signer or wallet has
closed. `resolveAnchor` passes on the light client's `ZcashError` when `light.getTreeState`
fails.

A native panic is reported differently by the two APIs on React Native. A voting call
rejects with `RUNTIME_PANIC`, then calls on that runtime with `DOMAIN_INVALID`. A wallet
call rejects with `RUNTIME_UNAVAILABLE` (recovery `reopen`), then calls on the wallet with
`WORKER_CRASHED` or `CLOSED` (see
[native panics on React Native](errors-lifecycle.md#native-panics-on-react-native)). An
app that votes handles both sets the same way: close voting and the wallet, then open both
again.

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
- A round's proposals (their ids, titles, options, option labels and how many options
  each has) come from the vote server and are not signed by the config. A dishonest or
  compromised vote server could relabel or reorder the options, so the index a voter picks
  is cast for a different choice than the one shown. When the dynamic config lists more
  than one vote server, `round()` asks every one, and every server that answers must give
  the same proposals in the same order, or the round rejects with `SERVERS_DISAGREE`:
  `round()`, `ballot()`, `advance()` and the delegation calls all fetch the round this
  way, so a ballot is only cast against proposals every answering server agreed on. A
  server that fails, or whose round does not bind to the config, is left out, so the check
  is only as strong as the honest servers that answer. With one vote server there is
  nothing to cross-check, and the proposals are that server's word. Apps should show the
  proposals from `round()` (not from another source), treat `SERVERS_DISAGREE` as a
  reason not to vote rather than retry against fewer servers, and, for a high-stakes
  round, compare the proposals with the round's published announcement. The vote chain's
  `proposals_hash` does not help: it is chosen by whoever creates the round with no
  canonical encoding, so a wallet cannot recompute it from the proposals.
- The hotkey secret is as sensitive as a mnemonic for the round. `deriveHotkey` derives it
  from the account's spending key, so the mnemonic recovers it; a copy the app caches, or
  a random one from `generateHotkey`, is the app's to keep. It goes to the engine as bytes,
  and the package clears its own copies after each call; clear yours when done.
- Requests carry no cookies or referrer (on React Native, unless a `fetch` you pass adds
  them). See [Network privacy](#network-privacy) for what servers can still link.

## Network privacy

Voting protects what a ballot says, not who sends it:

- Every server sees the device's IP address and the timing of its requests: the config
  host, the vote servers (the round, the round list, chain submissions), the helpers that
  receive vote shares, and the PIR servers. Requests from one address at one time can be
  linked to each other, and to the wallet's lightwalletd traffic from that address.
- On React Native, without a `fetch` of yours, the engine's own HTTP client performs
  every request: configs, rounds, the round list and the round driver's. It has no
  cookie store at all, sends no `Cookie`, `Referer` or `Origin` header, and never
  follows a redirect, so no cookie can be linked to a device's helper posts.
- Everywhere else, and with a `fetch` you pass, every request goes through `fetch` with
  `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`, and is refused once it was
  redirected. In browsers and on Node that sends and stores no cookies or HTTP
  authentication. A `fetch` you pass must not add them back. React Native's own `fetch`
  does: it follows redirects whatever `redirect` says, and on iOS it attaches the app's
  cookies from the shared cookie store to the redirected request (a 307 or 308 repeats a
  POST body there too). The package refuses the response only after the request has gone.
  So on React Native pass a `fetch` that follows no redirects and has no cookie store,
  or none at all.
- The staging dynamic config names a single PIR endpoint (`stage.pir.valargroup.org`),
  so that one server sees every PIR query from every voter (the queries hide which
  nullifiers are asked about, not who asks or when) and is a single point of failure for
  delegation. Two vote servers are named.
- The engine spreads helper shares over time on purpose; they are easier to link by
  timing when sent all at once or right after the vote is cast.
- To hide the address, pass a `fetch` that goes through Tor or a proxy you trust, and do
  the same for the wallet's lightwalletd and PIR traffic. A proxy sees what the servers
  see; it hides the address only from them. zcash.js has no built-in Tor support.
