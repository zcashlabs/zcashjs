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

## Trust

- The static config is pinned by its SHA-256 checksum; each round's election key must be signed by a key it names.
- Vote-chain round metadata supplies the snapshot height and roots; a server advertising an election key the
  config did not sign is refused.
- The hotkey secret is app-owned, like a mnemonic. Delegation is signed by the wallet's own key authority for the
  account; no spending key leaves the engine.
