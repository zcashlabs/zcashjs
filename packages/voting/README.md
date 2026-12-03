# @zcashlabs/zcash.js-voting

Shielded coin-holder voting for [`@zcashlabs/zcash.js`](https://github.com/zcashlabs/zcashjs), over Valar Group's
[`zcash_voting`](https://github.com/valargroup/zcash_voting) (draft ZIPs 1198, 1200 and 1244).

Voting runs inside the wallet's own native engine, the voting build of `@zcashlabs/zcash.js-native`, so it uses
the wallet database the engine already owns. The engine opens no connections: every request it makes (vote
chain, helpers, vote-tree sync, PIR) is performed by this package with `fetch`.

**Platforms:** React Native (iOS, Android) with the voting build of the native engine, and Node and browsers with
the same engine compiled to WebAssembly (`@zcashlabs/zcash.js-voting/engine`; browsers need cross-origin
isolation).

## Flow

```js
import { createWalletClient } from '@zcashlabs/zcash.js';
import { createVoting } from '@zcashlabs/zcash.js-voting';

const wallet = await createWalletClient(endpoint, { network: 'testnet', storage: { kind: 'native-filesystem', path } });
const voting = await createVoting(wallet, {
  // A pinned static config: the checksum authenticates it, and it names the keys that sign each round.
  config: 'https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:…',
  network: 'testnet',
  path: `${directory}/voting.db`,
  walletId: 'main',
});

const [{ roundId }] = voting.rounds();          // rounds the signed config authenticates
const round = await voting.round(roundId);       // proposals and timing, bound to the signed config
const hotkey = await voting.generateHotkey();    // keep hotkey.secret in secure storage

await voting.ballot(roundId, round.proposals.map(p => ({ proposalId: p.id, option: 0 })));
let report = await voting.advance(roundId, { hotkeySecret: hotkey.secret });
// report.quiescence.kind says what the round needs next, e.g. 'needs_bundle_setup'.

const signerToken = await voting.signer(accountId, mnemonic);
await voting.setupBundles(roundId, { accountId, treeState });  // the account's notes at the snapshot, in bundles
report = await voting.advance(roundId, {
  hotkeySecret: hotkey.secret,
  delegation: { accountId, signerToken, treeState },   // treeState: TreeState protobuf at the round's snapshot height
});

await voting.close();
```

A round entry in the config that does not decode, or that no trusted key signed, is left out of `rounds()` and
listed by `voting.skippedRounds()` as `{ roundId, reason: 'malformed' | 'unauthenticated', detail? }`; the other
rounds stay usable. A config that is malformed as a whole rejects `createVoting` with `CONFIG_INVALID` (the error
message says why), and one advertising versions this build does not support with `PROTOCOL_MISMATCH`.

## Engines on Node and in browsers

```js
import { createEngine } from '@zcashlabs/zcash.js-voting/engine';

const engine = createEngine({ wasm, root });   // Node: a directory; browsers: await createEngine({ wasm, directory })
const wallet = await createWalletClient(endpoint, { network: 'testnet',
  storage: { kind: 'native-filesystem', path: '/wallet' }, runtime: { engine } });
const voting = await createVoting(wallet, { engine, config, network: 'testnet', path: '/voting.db', walletId: 'main' });
```

The WebAssembly engine cannot unwind: a Rust panic on any engine thread aborts it, and with it every wallet and
voting run in that engine. The engine then fails fast. Calls in flight and later calls reject with
`WORKER_CRASHED`, never waiting forever. Close it and create a new engine; wallet and voting databases are intact
and reopen. On React Native, a panic is caught per runtime instead.

## Building a round

`createRoundBuilder({ engine, fetch })` covers what a round operator can do without keys:

```js
import { createRoundBuilder } from '@zcashlabs/zcash.js-voting';

const builder = createRoundBuilder({ engine });
// The snapshot the PIR fleet serves, joined with lightwalletd's tree state at that height.
const anchor = await builder.resolveAnchor({ pir: 'https://stage.pir.valargroup.org', light, network: 'testnet' });
const description = await builder.describeRound({ anchor, proposals, voteEndTime });
// Write `description` to a file, then run the dry-run proposal:
const command = builder.proposeCommand({ descriptionPath, node, chainId, from });
// Once the ceremony has produced the round id and election key:
const { entry, publicKey } = await builder.attestRound({ roundId, eaPk, layout: anchor.pirLayout, keyId, secret });
```

- `resolveAnchor` refuses a PIR fleet that serves another network or a non-Ironwood pool. It
  derives `nc_root` the way the wallet checks it.
- `describeRound` applies the chain's ballot rules (one-based ids up to 50, two to eight
  zero-based options). `proposals_hash` is provisioner-chosen, since the chain does not
  recompute it; this builder hashes `id:index=label,…|` with SHA-256, as `zcash_voting`'s
  provisioning code does.
- `attestRound` signs `zcash_voting`'s `RoundAuthPayloadV2`. The entry goes in a dynamic
  config's `rounds`, and the public key in the static config's `trusted_keys` for a
  self-run deployment.

Creating the round on the vote chain needs coordinator approval, and publishing it to
wallets that pin Valar's static config needs one of Valar's keys. This package prints the
dry-run command and never broadcasts.

## Trust

- The static config is pinned by its SHA-256 checksum; each round's election key must be signed by a key it names.
- Vote-chain round metadata supplies the snapshot height and roots; a server advertising an election key the
  config did not sign is refused.
- The hotkey secret is app-owned, like a mnemonic. Delegation is signed by the wallet's own key authority for the
  account; no spending key leaves the engine.
