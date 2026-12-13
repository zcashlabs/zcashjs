# Open a wallet

A wallet owns a local database and a worker. Supply an endpoint and choose where
to store its data:

```ts
import { createWalletClient } from '@zcashlabs/zcash.js';

const wallet = await createWalletClient('https://testnet.zec.rocks:443', {
  network: 'testnet',
  storage: { kind: 'node-filesystem', path: './my-wallet' },
});

try {
  const accounts = await wallet.accounts.list();
  console.log(accounts);
} finally {
  await wallet.close();
}
```

The SDK configures the light client, submission route, runtime, proving assets,
and transaction policy. Opening a wallet does not generate a recovery phrase,
attach a signer, scan the chain, or send a payment. See
[Accounts and signers](accounts-signers.md) to import or create an account.

## Defaults

| Option | Default |
| --- | --- |
| Network | Mainnet; use `network: 'testnet'` for testnet |
| Connection | The supplied endpoint, used for scanning and explicit submission |
| Runtime and proving | Bundled engine and workers; Sapling parameters downloaded on first use and checked against pinned SHA-256s ([details](platforms.md#proving-parameters)). React Native has no default: pass `proving: nativeProving(...)` (see [React Native](#react-native)) |
| Confirmations | 3 trusted and 3 untrusted; no zero-confirmation shielding |
| Observation | Poll every 5 seconds; buffer up to 16 updates |
| Spending and change | Ironwood only; transparent inputs disallowed |
| Fee rule | ZIP-317 standard |
| Transaction expiry | 80 blocks after the proposal's target height |
| Proposal lock expiry | 20 blocks |
| Shielding threshold | 10,000 zatoshis |
| Freshness | Require a synced wallet, with no allowed block lag |
| Startup recovery | Local/offline reconciliation; no automatic rebroadcast |
| Work queue | 64 calls in flight per wallet; one more fails with `RESOURCE_LIMIT` |
| Wallet database memory (WebAssembly runtime) | 16 MiB of SQLite heap shared by every wallet in one runtime; memory wallets keep their whole database there. When it is exhausted the call fails with `RESOURCE_LIMIT`: close wallets you no longer need |

The network preset supplies genesis and activation rules. The endpoint must match
that network; the SDK does not auto-detect or silently switch chains.
Ironwood-only defaults require Ironwood-capable funds and recipients. Other pools
or transparent shielding require an explicit transaction policy.

Call `wallet.sync()` before proposing a payment. Submission still requires a
valid account, spending authority, and an explicit send/broadcast call.

## Choose storage

Storage is required: the SDK never silently chooses a temporary wallet.

| Environment | Storage |
| --- | --- |
| Node | `{ kind: 'node-filesystem', path: './my-wallet' }` |
| Browser | `{ kind: 'browser-opfs', name: 'my-wallet' }` |
| React Native | `{ kind: 'native-filesystem', path: '/absolute/app/path/my-wallet' }` |
| Disposable session | `{ kind: 'memory' }` |

Memory storage loses local wallet state and operation records after close.
Back up recovery material separately. Only one owner should open a database at a
time; conflicting ownership can fail with `STORAGE_BUSY`.
Browser endpoints must support gRPC-Web and CORS. Node and React Native connect to
standard (native gRPC) lightwalletd endpoints. See [platforms](platforms.md).

## Encrypt storage at rest

Pass a 32-byte `encryptionKey` with persistent storage: `node-filesystem` on Node,
`native-filesystem` on React Native, and `browser-opfs` in browsers. All three use the
same on-disk format, so an encrypted wallet's files can move between them:

```ts
import { createWalletClient } from '@zcashlabs/zcash.js';

export async function openEncrypted(path: string, key: Uint8Array) {
  return createWalletClient('https://testnet.zec.rocks:443', {
    network: 'testnet',
    storage: { kind: 'node-filesystem', path, encryptionKey: key },
  });
}
```

The database and its rollback journal are encrypted with AES-256-GCM using a
per-file key derived from yours with HKDF-SHA256. Database pages are stored as
authenticated 4 KiB blocks. The journal is an append-only log of authenticated
frames, so an interrupted write cannot damage journal content that SQLite
already synced. Every block and frame is authenticated, and a modified block
fails to read rather than returning altered data. A journal whose header was never
synced (still zeros after a power loss) is treated as empty; any other damage there is
refused with `STORAGE_ERROR` and left in place.

Opening with the wrong key, without the key an encrypted wallet needs, or with a key
for a plaintext wallet fails with `STORAGE_KEY_MISMATCH`. In browsers the encryption
runs inside the wallet's WebAssembly, since SQLite's file calls are synchronous and
WebCrypto is not.

Your application derives and protects the key, for example from a password with
a memory-hard KDF. On React Native, where Hermes has none, use a random key held in
secure storage ([why](react-native-wallet.md#password-derived-keys-on-hermes)). The SDK makes one copy of the key, moves it to the wallet worker,
and clears it once storage is open, or as soon as opening fails. Storage clears its
derived master copy when the wallet closes. The SDK never touches your array: clear it
yourself when you no longer need it. JavaScript cannot guarantee that no other copy of
a byte array exists (an engine may move or copy objects in memory), so this limits the
key's lifetime rather than proving erasure. Opening an encrypted
database with the wrong key, or without one, fails with `STORAGE_KEY_MISMATCH`.
The same error is returned when a key is supplied for an existing plaintext
database: there is no in-place migration. A new encrypted database requires
account recovery.

Encryption covers file contents. It does not hide file sizes, write timing, or
the `owner.lock` file. It also does not stop an attacker with write access
from rolling an individual block back to an earlier version of the same block.
Node, OPFS and React Native storage use the same format, so an encrypted wallet's
files move between Node, browsers and devices.

## React Native

On React Native, storage and proving parameters live in app directories. Give both as
absolute paths starting with `/`, in a directory the OS does not back up, such as
`noBackupDirectory()` from the native package (see
[platforms](platforms.md#react-native) for why, and for other locations). Expo's
directories (`Paths.cache.uri` in current `expo-file-system`) are `file://` URIs: strip
the scheme first, or the path is refused with `INVALID_ARGUMENT`.

Every React Native wallet needs `proving: nativeProving({ directory })`, because the app
bundle carries no proving parameters. Without it, `createWalletClient` rejects with
`INVALID_ARGUMENT` (`detail: 'PROVING_REQUIRED'`) before it opens storage, rather than
the first send failing. A wallet that never proves, such as a view-only one, still passes
it; the files are read only when a proof needs them.

```ts
import { createWalletClient, nativeProving } from '@zcashlabs/zcash.js';

export async function openOnDevice(directory: string, key: Uint8Array) {
  return createWalletClient('https://testnet.zec.rocks:443', {
    network: 'testnet',
    storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: key },
    proving: nativeProving({ directory: `${directory}/zcash-params` }),
  });
}
```

The native library connects to a standard lightwalletd such as `testnet.zec.rocks` over
HTTP/2 gRPC, so no `fetch` is needed. To use a gRPC-Web endpoint instead, pass a streaming
`fetch` as `transportOptions.fetch` (see [platforms](platforms.md#light-client-transports)).

Fetch the parameters once, before the first proof, with `downloadProvingParameters`
(about 51 MB from `https://download.z.cash/downloads/`, or from `baseUrl`). It verifies
each file natively and renames it into place, and resumes an interrupted download. Files
that are already present and valid are skipped (see
[proving parameters](platforms.md#proving-parameters) for errors and first-run advice):

```ts react-native
import { downloadProvingParameters } from '@zcashlabs/zcash.js';
import type { FetchLike } from '@zcashlabs/zcash.js';

export async function prepareProving(directory: string, streamingFetch: FetchLike) {
  await downloadProvingParameters({ directory: `${directory}/zcash-params`, fetch: streamingFetch });
}
```

## Override configuration

Pass a preset name, a registered `Network`, or a full `NetworkDefinition` as
`network`. Configure the endpoint through `transportOptions`:

```ts
import { createWalletClient } from '@zcashlabs/zcash.js';

export async function openWallet(endpoint: string) {
  return createWalletClient(endpoint, {
    network: 'testnet',
    storage: { kind: 'node-filesystem', path: './my-wallet' },
    transportOptions: { timeoutMs: 15000, sourceId: 'my-node' },
    confirmations: { trusted: 5, untrusted: 5, allowZeroConfirmationShielding: false },
    observation: { pollIntervalMs: 3000, maxBufferedUpdates: 16 },
  });
}
```

`runtime` accepts individual budget overrides. `confirmations`, `observation`,
`recovery`, `proving`, and `transactionPolicy` accept their complete option
objects. A supplied transaction policy also supplies the query confirmations
unless `confirmations` is explicit; if both are provided, they must match.
See [proposals](proposals.md) for transaction policy and [operations and
recovery](operations.md) for recovery options.

An explicit `runtime.baseline` selects a compatible authenticated runtime.
`runtime.engine` runs the wallet on a native engine instead, such as the voting
engine on Node or in a browser, with `native-filesystem` storage in that engine's
file system; see [Coin-holder voting](voting.md#runtime-engine-and-engine-host).
Omitted `proving` downloads the Sapling parameters on first use (on Node into
`~/.cache/zcash.js/sapling-params`). `downloadedProving({ directory, baseUrl, fetch })`
changes where they are cached and downloaded from, and `packagedProving(saplingParams)`
takes them from `@zcashlabs/zcash.js-sapling-params` with no download (see
[proving parameters](platforms.md#proving-parameters)). Custom `proving` supplies reviewed
asset requirements and a byte-loading callback; lengths and digests are checked. No remote
proving service is supplied.

## Supply your own clients

For separate scanning and submission routes, offline wallets, or a custom
transport, supply the components directly:

```ts
import { createWalletClient } from '@zcashlabs/zcash.js';
import type { LightClient, WalletStorage } from '@zcashlabs/zcash.js';

export function openReadOnly(light: LightClient, storage: WalletStorage) {
  return createWalletClient({
    network: light.network,
    light,
    storage,
    confirmations: { trusted: 3, untrusted: 3, allowZeroConfirmationShielding: false },
    observation: { pollIntervalMs: 5000, maxBufferedUpdates: 16 },
    recovery: { mode: 'offline' },
  });
}
```

In this component form, `broadcaster` and `transactionPolicy` are explicit:
omitting them leaves submission and planning unconfigured. Providing only
`light` enables scanning, not broadcasting.

Always await `wallet.close()`. Returned signers remain caller-owned and need
their own `dispose()`. See the [walkthrough](walkthrough.md) for cleanup.
