# @zcashlabs/zcash.js-voting

Shielded coin-holder voting for [`@zcashlabs/zcash.js`](https://github.com/zcashlabs/zcashjs), over Valar Group's
[`zcash_voting`](https://github.com/valargroup/zcash_voting) (draft ZIPs 1198, 1200 and 1244).

**Platforms:** Node and browsers, with the voting engine compiled to WebAssembly
(`@zcashlabs/zcash.js-voting/engine`, with `engine.wasm` in `@zcashlabs/zcash.js-voting-engine`), and React Native (iOS,
Android) with `@zcashlabs/zcash.js-native-voting`, the voting build of the native core. Browsers need a bundler and cross-origin
isolation. The developer guide's [voting chapter](https://zcashlabs.github.io/zcashjs/api/voting.html) covers
setup on each platform.

Voting runs inside the engine the wallet runs on, so it uses the wallet database that engine already owns. On
React Native the engine performs every request itself (configs, rounds and the round list, and the round driver's:
vote chain, helpers, vote-tree sync, PIR), off the JavaScript thread, with no cookie store and no redirects followed.
On Node and in browsers, and on React Native when you pass `fetch`, this package performs them with `fetch`, passing
bodies as bytes.

## Install

This package, the SDK and (on React Native) the native core share one version, install from the `next` tag,
and pin each other's exact version:

```sh
# Node and browsers
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-voting@next
# React Native
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native-voting@next @zcashlabs/zcash.js-voting@next
```

On React Native, `@zcashlabs/zcash.js-native-voting` (the voting build of the native core) replaces
`@zcashlabs/zcash.js-native`; for one platform, install `-native-voting-android` or `-native-voting-ios`. Install one
native package per platform, never two. With a wallet build, `createVoting` fails with `RUNTIME_UNAVAILABLE`.

## Flow

```ts
import { createWalletClient, createLightClient, nativeProving } from '@zcashlabs/zcash.js';
import { createVoting } from '@zcashlabs/zcash.js-voting';

/** The app's secure storage: Keychain or Keystore on React Native (e.g. expo-secure-store), the OS keychain elsewhere. */
interface Secrets { get(key: string): Promise<Uint8Array | undefined>; set(key: string, value: Uint8Array): Promise<void> }

export async function vote(endpoint: string, directory: string, key: Uint8Array, mnemonic: Uint8Array, secrets: Secrets) {
  // React Native: an absolute path in app storage. On Node and browsers, see "Engines" below.
  const wallet = await createWalletClient(endpoint, {
    network: 'testnet', storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: key },
    // React Native wallets name their proving parameter files; elsewhere, leave this out.
    proving: nativeProving({ directory: `${directory}/zcash-params` }),
  });
  try {
    const light = await createLightClient(endpoint, { network: 'testnet' });
    const voting = await createVoting(wallet, {
      // A pinned static config: the checksum authenticates it, and it names the keys that sign each round.
      config: 'https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f',
      network: 'testnet',
      walletId: 'main',
      // No `path`: the voting database is `voting.db` in the wallet's directory. An encrypted wallet requires
      // this (its voting data is encrypted with the wallet's key), and refuses a `path` with INVALID_ARGUMENT.
    });

    try {
      // An open round: ACTIVE on the vote chain, and its end (Unix seconds) still ahead. One request for the
      // chain's round list; each round comes bound to the signed config.
      const [open] = await voting.openRounds();
      if (!open) throw Error('No open round');
      const { roundId, round } = open;

      // The account to delegate. After every app start, its signer token: the token is not stored. `mnemonic` is
      // UTF-8 bytes; clear them after.
      const [account] = await wallet.accounts.list();
      if (!account) throw Error('The wallet has no account');
      const accountId = account.id;
      let signerToken: number;
      try { signerToken = await voting.signer(accountId, mnemonic); } finally { mnemonic.fill(0); }

      // The round's hotkey, derived from the account's key and the round id: the same mnemonic gives it back on any
      // device, so a lost copy never loses the round's delegated weight (generateHotkey() is random, and lost with
      // its copy). The stored copy is a cache: with it, a later run can vote without the mnemonic.
      const hotkeyKey = `voting-hotkey.main.${accountId}.${roundId}`;
      let hotkeySecret = await secrets.get(hotkeyKey);
      if (!hotkeySecret) {
        hotkeySecret = (await voting.deriveHotkey(roundId, { accountId, signerToken })).secret;
        await secrets.set(hotkeyKey, hotkeySecret);
      }

      await voting.ballot(roundId, round.proposals.map(p => ({ proposalId: p.id, option: p.options[0]?.index ?? null })));
      let report = await voting.advance(roundId, { hotkeySecret });
      // report.quiescence.kind says what the round needs next, e.g. 'needs_bundle_setup'.

      // The tree state at the round's snapshot height: the SDK TreeState's `.encoded` bytes (the lightwallet
      // TreeState protobuf), not the TreeState object.
      const state = await light.getTreeState({ height: round.roundParams.snapshot_height });
      await wallet.sync({ target: state.point });   // eligibility and setupBundles need the wallet scanned to the snapshot
      const treeState = state.encoded;

      await voting.setupBundles(roundId, { accountId, treeState });  // the account's notes at the snapshot, in bundles
      report = await voting.advance(roundId, {
        hotkeySecret,
        delegation: { accountId, signerToken, treeState },   // roundName defaults to the round title
      });
      await voting.releaseSigner(signerToken);   // the account's spending key leaves the engine
      return report;
    } finally {
      await voting.close();
    }
  } finally {
    // After voting: voting runs on the wallet's engine.
    await wallet.close();
  }
}
```

A round entry in the config that does not decode, or that no trusted key signed, is left out of `rounds()` and
listed by `voting.skippedRounds()` as `{ roundId, reason: 'malformed' | 'unauthenticated', detail? }`; the other
rounds stay usable. A static or dynamic config that fails to decode or validate, including one listing no
dynamic config URLs or no vote servers, rejects `createVoting` with `CONFIG_INVALID` (the error's `cause` says
why), and one advertising versions this build does not support with `PROTOCOL_MISMATCH`.

`createVoting` tries the dynamic config mirrors in order. When every mirror fails, it rejects with the last
mirror's error: `TRANSPORT_ERROR` if it could not be fetched, `CONFIG_INVALID` or `PROTOCOL_MISMATCH` if it was
refused. `round()` asks every vote server at once and uses the first, in config order, that answers; when none
answers, it rejects with the last server's error. A round the config does not authenticate fails with
`INVALID_ARGUMENT` before any request.

`round.status` is a `RoundStatus` (`PENDING` 4, `ACTIVE` 1, `TALLYING` 2, `FINALIZED` 3, `CEREMONY_FAILED` 5);
ballots are taken only while it is `ACTIVE` and before `voteEndTime`. `ballot` rejects with `INVALID_ARGUMENT` for an
empty `choices` (skip a proposal with `option: null`) or a closed round. After voting ends, `advance` returns
`{ quiescence: { kind: 'round_closed', status, unmet? } }`.

`eligibility` resolves `{ eligible: false }` with zero counts when the account has no spendable notes at the snapshot
(or too few to reach the minimum weight); `setupBundles` rejects with `NOT_ELIGIBLE` for it.
`signer(accountId, mnemonic, passphrase?)` takes the mnemonic and passphrase as UTF-8 `Uint8Array`s, like the SDK's
`accounts.import`; clear them after the call. It also accepts strings, which cannot be cleared. The token keeps the
account's spending key in the engine until `releaseSigner(token)` or `close()`: release it once the delegation's
`advance()` has returned.

`openRounds({ signal?, nowSeconds?, fresh? })` fetches the vote server's overview of the rounds not yet finalized
(`/shielded-vote/v1/rounds/overview`; the full list, `/shielded-vote/v1/rounds`, from a server without it), reuses it
for 60 seconds unless `fresh` is `true`, and returns the rounds open for ballots, `[{ roundId, round }]`, each bound
to the signed config; it writes nothing to the voting database. `round(roundId)` fetches one round and registers it.
The engine authenticates the config once (in `createVoting`, on a runtime of its own, off the JavaScript thread on
React Native and Node) and reuses that for the same bytes. `refresh()` fetches the dynamic config again, for rounds published since `createVoting`.

Round ids are 64 hex digits, as `rounds()` returns them; any other `roundId` fails with `INVALID_ARGUMENT`.

Byte inputs must be `Uint8Array`s: `hotkeySecret` (64 bytes) and every `treeState`. Anything else fails with
`INVALID_ARGUMENT` naming the field. `config` must be an absolute `http(s)` URL pinned with
`?checksum=sha256:<64 hex digits>`; an unpinned URL fails with `INVALID_ARGUMENT` unless you pass
`allowUnpinnedConfig: true`, which trusts whatever static config the server returns (use it only for a config you
control). The Flow above pins Valar's staging config, on testnet. No mainnet config is published yet, so mainnet
voting is not available: `network: 'mainnet'` is accepted, but there is no production config to pin until a round
operator publishes one. To pin another, check the static config's contents and take
the SHA-256 of its exact bytes, for example `curl -fsS <static config URL> | sha256sum`.

`advance(roundId, { nowSeconds })` runs the driver as if the time were `nowSeconds` (Unix seconds) instead of
the system clock, which decides the round's phase; omit it outside tests.

`advance(roundId, { onProgress })` calls `onProgress` with the driver's events as the run goes (steps, proof start and
progress, plan tallies), then once with `{ kind: 'quiescence' }`; `maxProofConcurrency` (1 to 15, default 1) is how many
vote proofs it proves at once, about 220 MB each. A run is durable: after a suspend or kill, the next `advance` continues.
On app start and on every return to the foreground, `advance` each round in progress until it needs the voter or ends
with `no_work_left`. `background_share_work_only` means only helper shares are left: `trackShares(roundId)` runs one pass
of that work and returns `next_delay_seconds` until the next. The developer guide's voting chapter lists what to do for
every `quiescence.kind`, proof costs, and how to schedule share passes on React Native (AppState, iOS
`BGTaskScheduler`, Android `WorkManager`).

`advance(roundId, { signal })` rejects with `ABORTED` at once, even mid-proof: a proof already running finishes
on its own thread and is kept for the next run. `close()` stops running
`advance()` calls (they reject with `CLOSED`), waits for every call in flight, releases the `signer()` tokens still
held, then closes the voting database (without waiting for a proof in progress: `whenProofsSaved()` waits for it,
so call it before closing the wallet);
calls still waiting when it runs, and later calls, reject with `CLOSED`. The `signal`
option of `createVoting` covers only its own config fetches. Every call that can wait on the network takes a
`signal` and rejects with `ABORTED` when it aborts: `round(roundId, { signal })`, `ballot(roundId, choices, { signal })`,
`input.signal` for `eligibility` and `setupBundles`, `advance(roundId, { signal })` and `resolveAnchor({ …, signal })`.
Every config and round request has a fixed 30-second timeout, after which it fails with `TRANSPORT_ERROR`; the
driver's own requests (PIR among them) each have the deadline the driver gives them, up to 60 seconds for PIR.

Every failure is a `VotingError` (test with `isVotingError`, as `isZcashError` does for the SDK): an `Error` with a
`code` and a fixed message that never contains a URL, path, server or engine text, or a secret. Such text, when there
is any, is in `error.cause`, for diagnostics only.

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENT` | A bad option or input; the message names the field. |
| `TRANSPORT_ERROR` | A request failed, was redirected, returned an HTTP error or had no full response within 30 s (the HTTP status as `error.status`, the original error as `cause`); also every dynamic config mirror failing to fetch. |
| `CONFIG_INVALID` | A static or dynamic config that fails to decode or validate, or a checksum mismatch. |
| `PROTOCOL_MISMATCH` | An unsupported config version, a malformed engine result, or (from `resolveAnchor`) a PIR fleet that is not Ironwood or serves a malformed or unsupported snapshot. |
| `NETWORK_MISMATCH` | `options.network` is not the wallet's network; or, from `resolveAnchor`, the PIR fleet or the light client is on another network (a light client or wallet on a custom network is only ever `regtest`). The PIR snapshot names no block hash, so `resolveAnchor` checks the light client's network and the snapshot height, not that both follow the same history. |
| `RUNTIME_UNAVAILABLE` | No voting engine: the wallet is not on one, it was built without voting, or `options.engine` is missing. From `createEngine`: no cross-origin isolation, an unbundled worker, a module that is not the voting engine, or an ABI mismatch. |
| `ASSET_UNAVAILABLE` | From `createEngine`: reading `wasm` failed (Node), or fetching it failed or returned an HTTP error (browsers; the status as `error.status`). On both hosts: no `wasm` was given and the engine package, `@zcashlabs/zcash.js-voting-engine`, did not load: a broken install. |
| `STORAGE_ERROR` | The voting database is encrypted with another key than the wallet's; from `createEngine` in a browser, the OPFS directory could not be opened. |
| `STORAGE_BUSY` | The voting database is open in another owner. |
| `RESOURCE_LIMIT` | Too many engine calls or runtimes open; retry later. |
| `ABORTED` | A `signal` aborted the call. |
| `CLOSED` | Voting, the wallet or the engine was closed. |
| `NOT_ELIGIBLE` | From `setupBundles`: no spendable notes at the snapshot, or too few for the minimum weight. |
| `SYNC_REQUIRED` | The wallet is not scanned to the round's snapshot height: sync it there, then call again. |
| `RETRY_LATER` | The voting database is busy, a bundle is locked by another run, or a PIR server is briefly unavailable: call again later. |
| `WORKER_CRASHED` | The WebAssembly engine aborted, during startup or later; create a new engine. |
| `RUNTIME_PANIC` | React Native: the native engine panicked; later calls on that runtime fail with `DOMAIN_INVALID`. |
| `DOMAIN_INVALID` | React Native: a call on a runtime that panicked earlier. |
| `SERVERS_DISAGREE` | The configured vote servers that answered describe a round's proposals differently (ids, titles, options, their order or count); `round()`, `ballot()` and every call that fetches the round reject. The config does not sign proposals. |
| `VOTING_FAILED` | Any other engine failure; the engine's text is in `error.cause`. |

The codes are the same on every platform. Any other engine code is reported as the documented code it means (or
`VOTING_FAILED`), with the engine's own as `error.engineCode`. `close()` resolves even when the wallet (which closes its
voting database) or the engine closed first.

`signer()` runs on the wallet's key authority and can also reject with the wallet's own codes.

## Engines on Node and in browsers

```ts
import { createWalletClient } from '@zcashlabs/zcash.js';
import { createVoting } from '@zcashlabs/zcash.js-voting';
import { createEngine } from '@zcashlabs/zcash.js-voting/engine';

export async function openOnNode(root: string, endpoint: string, config: string) {
  const engine = await createEngine({ root });   // Node: `root` is an existing directory the engine sees as `/`
  // Browsers: const engine = await createEngine({ directory });   // an OPFS directory, default `zcash-voting`
  const wallet = await createWalletClient(endpoint, { network: 'testnet',
    storage: { kind: 'native-filesystem', path: '/wallet' }, runtime: { engine } });
  const voting = await createVoting(wallet, { engine, config, network: 'testnet', walletId: 'main' });
  return { engine, wallet, voting };
}
```

`createEngine` returns a promise on both hosts, and `close()` does too. The engine (`engine.wasm`, about 34 MB)
is in `@zcashlabs/zcash.js-voting-engine`, a dependency this package installs, and is the default. It is a package
of its own so that only Node and browser code imports it: React Native resolves this package to entries that
never do, so an app bundle carries no `engine.wasm`. If it does not load, the install is broken, and `createEngine`
without `wasm` rejects with `ASSET_UNAVAILABLE`. Its `build.json` records the engine's SHA-256 and source revision. Pass
`wasm` (a path, URL or bytes; in browsers also a `Response` or compiled `WebAssembly.Module`) to load it from
elsewhere, for example a CDN; on Node, `wasm` must be a path, `file:` URL or bytes, and an `http(s)` URL fails
with `INVALID_ARGUMENT`. The file is also exported as `@zcashlabs/zcash.js-voting-engine/engine.wasm`. This
package exports `./package.json` too. `./engine` has a `browser` condition, so `--conditions=browser` selects the
browser engine. `engine.start()` always returns a promise, rejecting with `CLOSED` or `WORKER_CRASHED` on a closed
or failed engine. A `wasm` that is not WebAssembly at all rejects with `RUNTIME_UNAVAILABLE`, the platform's `CompileError` as `cause`.

In browsers the engine runs in module workers and imports the bare `@zcashlabs/zcash.js/engine-host`, so it needs
a bundler: webpack 5 and Vite work without configuration, and emit the default `engine.wasm` as an asset; plain
rolldown or Rollup need a worker plugin, and without one `createEngine` rejects with `RUNTIME_UNAVAILABLE` and a
message naming the bundler requirement. The page needs cross-origin isolation
(`Cross-Origin-Opener-Policy: same-origin`, and `Cross-Origin-Embedder-Policy: require-corp` or
`credentialless`) for shared memory; without it `createEngine` rejects with `RUNTIME_UNAVAILABLE`.

The WebAssembly engine cannot unwind: a Rust panic on any engine thread aborts it, and with it every wallet and
voting run in that engine. The engine then fails fast. Calls in flight and later calls reject with
`WORKER_CRASHED`, never waiting forever. Close it and create a new engine; wallet and voting databases are intact
and reopen. On React Native, a panic is caught per runtime instead. Calls on a closed engine fail with `CLOSED`.

## Building a round

`createRoundBuilder({ engine, fetch })` covers what a round operator can do without coordinator keys:

```ts
import type { LightClient } from '@zcashlabs/zcash.js';
import { createRoundBuilder } from '@zcashlabs/zcash.js-voting';
import type { RoundAnchor } from '@zcashlabs/zcash.js-voting';
import type { VotingEngine } from '@zcashlabs/zcash.js-voting/engine';

export async function describe(engine: VotingEngine, light: LightClient, voteEndTime: number) {
  const builder = createRoundBuilder({ engine });
  // The snapshot the PIR fleet serves, joined with lightwalletd's tree state at that height.
  const anchor = await builder.resolveAnchor({ pir: 'https://stage.pir.valargroup.org', light, network: 'testnet' });
  const proposals = [
    { id: 1, title: 'Fund the grant', options: [{ index: 0, label: 'Support' }, { index: 1, label: 'Oppose' }] },
  ];
  return { anchor, description: await builder.describeRound({ anchor, proposals, voteEndTime }) };
}

// Write `description` to a file, then print the dry-run proposal:
export function propose(engine: VotingEngine, descriptionPath: string, node: string, chainId: string, from: string) {
  return createRoundBuilder({ engine }).proposeCommand({ descriptionPath, node, chainId, from });
}

// Once the ceremony has produced the round id and election key:
export async function attest(engine: VotingEngine, anchor: RoundAnchor,
  roundId: string, eaPk: Uint8Array | string, keyId: string, secret: Uint8Array) {
  const { entry, publicKey } = await createRoundBuilder({ engine })
    .attestRound({ roundId, eaPk, layout: anchor.pirLayout, keyId, secret });
  return { entry, publicKey };
}
```

- `resolveAnchor` refuses a PIR fleet that serves another network or a non-Ironwood pool. It
  derives `nc_root` the way the wallet checks it.
- `describeRound` applies the chain's ballot rules: 1 to 50 proposals with ids `1, 2, …` in
  order, each with two to eight options given as `{ index, label }` objects with zero-based
  `index` in order (not plain strings). A label cannot contain `:`, `=`, `,` or `|`.
  `proposals_hash` is provisioner-chosen, since the chain does not recompute it; this builder
  hashes `id:index=label,…|` with SHA-256, as `zcash_voting`'s provisioning code does.
  `voteEndTime` is in Unix **seconds** (not `Date.now()` milliseconds) and must be in the
  future.
- `attestRound` signs `zcash_voting`'s `RoundAuthPayloadV2` with the operator's own key:
  `secret` is a 32-byte ed25519 secret key. `eaPk` is the election key, either base64 (as
  `voting.rounds()` returns it) or a `Uint8Array`. `keyId` names the key in the static config's
  `trusted_keys` (1 to 128 characters). The entry goes in a dynamic
  config's `rounds`, and the public key in the static config's `trusted_keys` for a
  self-run deployment.

Creating the round on the vote chain needs coordinator approval, and publishing it to
wallets that pin Valar's static config needs one of Valar's keys. This package prints the
dry-run command and never broadcasts.

## Trust

- The static config is pinned by its SHA-256 checksum (unless `allowUnpinnedConfig` is set); each round's election key must be signed by a key it names.
- Vote-chain round metadata supplies the snapshot height and roots; a server advertising an election key the
  config did not sign is refused. A round's `status` and `voteEndTime` are the vote server's, unsigned: a dishonest
  server can show an open round as closed or the reverse.
- A round's proposals (ids, titles, options, their order and count) are the vote server's too, unsigned: a dishonest
  server could relabel options so a ballot's index picks another choice. With more than one vote server configured,
  every server that answers must agree on them, or the round rejects with `SERVERS_DISAGREE`; with one there is
  nothing to cross-check. The vote chain's `proposals_hash` has no canonical encoding, so it cannot be checked.
- Requests carry no cookies (`credentials: 'omit'`) or referrer. Servers still see the device's address and timing;
  route `fetch` through Tor or a proxy to hide it (on React Native, passing `fetch` routes every request through it).
  React Native's own `fetch` follows redirects and, on iOS, sends the app's cookies to the redirect target: on React
  Native pass a `fetch` that follows no redirects and has no cookie store, or none.
- The hotkey secret is app-owned, like a mnemonic: the engine never stores it. Store it per wallet and round before
  its first use and load it on every later run; a hotkey made again on a rerun cannot vote with the weight delegated to
  the first. The guide's voting chapter has a React Native example (secure storage, resume, progress, share passes,
  errors). Delegation is signed by the wallet's own key authority for the
  account; no spending key leaves the engine.
