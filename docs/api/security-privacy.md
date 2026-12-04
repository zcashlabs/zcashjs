# Security and privacy

Keep spending secrets out of wallet SQLite and ordinary backups. Treat viewing keys, history, addresses, memos, PCZTs and operation records as sensitive even when they cannot spend funds.

## Data paths

Applications own mnemonic generation, backup and input collection. Supplied secret bytes are copied into the authority domain; memory signers expose only opaque authority. Best-effort clearing cannot erase every JS copy, string, garbage-collected allocation or crash artifact. WASM and workers are not secure enclaves and cannot defend against malicious application code in the same trust domain.

Wallet storage includes viewing authority, recovery metadata and financial history. Persistent storage on every platform (Node filesystem, browser OPFS and React Native native storage) supports [authenticated at-rest encryption](wallet-runtime.md#encrypt-storage-at-rest) with a 32-byte key the application supplies, in one shared format. Without that key the files are plaintext; memory storage is never encrypted. Encryption does not hide file sizes, write timing or the `owner.lock` file. No persistent spending-secret vault is established. Exporting a UFVK/UIVK requires explicit disclosure acknowledgment; outgoing recovery is limited by key policy and available transaction data.

## React Native

The same rules apply on a device, with these additions (details in
[Platforms](platforms.md#react-native)):

- Keep the wallet and proving parameters in `noBackupDirectory()` from the native
  package, which iOS and Android never back up. A wallet in a backed-up directory is
  copied off the device, in plaintext unless it uses `encryptionKey`.
- Pass an `encryptionKey` and keep it in the Keychain (iOS) or a Keystore-backed store
  (Android), for example as a `ThisDeviceOnly` item. A database restored without its key
  cannot be opened (`STORAGE_KEY_MISMATCH`); recover the account from its mnemonic instead.
- The SDK creates the storage directory with mode `0700` and refuses an existing one that
  is a symlink, belongs to another user or is open to group or other users
  (`STORAGE_ERROR`, `detail: 'STORAGE_DIRECTORY_UNSAFE'`).
- iOS data protection decides when the files can be read: with
  `NSFileProtectionComplete`, background work while the device is locked fails with
  `STORAGE_ERROR`.
- Mnemonics and keys reach the native library as bytes; clear your arrays after the call.
  Native code is no more a secure enclave than WebAssembly, and code in the same app can
  read the wallet's memory.
- The native library makes no requests of its own: only the ones the app asks for, to
  the servers it chooses. Its iOS privacy manifest declares no tracking and no collected
  data.
- The SDK and the native package install app-wide globals when the engine lacks them
  (see [Platforms](platforms.md#react-native)).

[Secrets](react-native-wallet.md#secrets) shows where to keep the mnemonic and the storage key: the Keychain or Keystore, with the accessibility class background work needs, and the mnemonic behind biometrics.

## Network disclosure

Public address/UTXO requests reveal addresses and their grouping. Transaction fetches reveal interest in a txid. Sync ranges/timing reveal activity patterns. Broadcast links a connection with transaction bytes. A proxy adds an observer; tokens correlate requests. No viewing or spending keys should be sent just to obtain chain data. The SDK has no automatic provider failover and no remote proving that could broaden disclosure.

On React Native the platform's `fetch` follows HTTP redirects before the SDK can refuse
them: the redirect target receives the request's headers on Android, those from a
`headers` callback included, and on both platforms a 307 or 308 resends the POST body, for
a broadcast the raw transaction. The native gRPC transport does not follow redirects.
Configure the final URL of HTTP endpoints and send credentials only to endpoints you trust;
see [light-client transports](platforms.md#light-client-transports).

Default unified receive addresses link all available supported receivers and allow transparent receipt. Shielded-only requests are explicit. Shielding cannot erase already public history. External PCZT handoff must minimize disclosed metadata while retaining enough for qualified independent review; returned effects and authorization are revalidated in Rust.

### Proving parameter downloads

A wallet that makes a Sapling proof without `@zcashlabs/zcash.js-sapling-params` downloads the Sapling proving parameters (about 51 MB) once: on Node and in browsers when `proving` is omitted, on React Native through `downloadProvingParameters`. The default host is `https://download.z.cash/downloads/`, run by the Zcash project, not by the wallet's endpoint provider. That host sees the device's IP address and the time of the download, which suggests a first Sapling proof is near; it sees no keys, addresses or transactions. Pass `baseUrl` to download from a host you choose, serve the files with the app, or install the package (`proving: packagedProving(saplingParams)`) so no download happens. Every source is checked against the SDK's pinned lengths and SHA-256s before use. See [proving parameters](platforms.md#proving-parameters).

## Network privacy for voting and PIR

Voting and private retrieval protect *what* is asked or sent, not *who* is asking:

- Every server sees the device's IP address and the timing of its requests. Voting
  contacts the config host, the vote servers (the round, the round list, chain
  submissions), the helpers that receive vote shares, and the PIR servers. Requests from
  one address at one time can be linked to each other, and to the wallet's
  lightwalletd traffic from the same address.
- `@zcashlabs/zcash.js-voting` sends every request with `credentials: 'omit'` and
  `referrerPolicy: 'no-referrer'`: no cookies or HTTP authentication are sent or stored,
  so a cookie jar cannot link a device's helper posts to each other or to its other
  traffic. A `fetch` you pass must do the same: a cookie-sharing HTTP client defeats it.
- The engine spreads helper shares over time on purpose; they are easier to link by
  timing when sent all at once or right after the vote is cast.
- To hide the address, route the traffic through Tor or a proxy you trust: pass a `fetch`
  that does (voting's `fetch` option, PIR's `pir.fetch`, and the wallet's own transport for
  lightwalletd). A proxy sees everything the servers see; it hides the address only from
  the servers. zcash.js has no built-in Tor support.
- Round status and end time come from the vote server unsigned (see
  [Voting trust](voting.md#trust)). The voting guide's
  [Network privacy](voting.md#network-privacy) repeats this for app developers.

## Private retrieval (PIR)

See [Private retrieval](private-retrieval.md): what each PIR product hides, what it
doesn't, and how to opt in.

## Application responsibilities

Serve the SDK's bundled WebAssembly and worker files from your own deployment, as built, and protect the application against injected code (for example with a Content Security Policy): code in the same origin or app can read the wallet's memory. Choose the endpoints, the storage location and its encryption key, and keep credentials out of browser bundles and diagnostics. Proving parameters are checked against the SDK's pinned lengths and SHA-256s before use. Without secure randomness the SDK fails closed (`ENTROPY_UNAVAILABLE`); mnemonic generation remains outside zcash.js.

React Native loads no WebAssembly and fetches no executable code: the native core is
compiled into the app from the native package, whose `native-build.json` lists the
SHA-256 of its libraries. Pin the SDK and the native package to one exact version in the
app's lockfile, which records their npm integrity hashes, and review changes to them like
other native code.

::: info Requires Qualification
Protocol validation, timing behavior, RNG wiring, asset integrity, storage recovery, redaction and signer review require dedicated security/functional evidence. Source timing caveats are not resolved by compiling to WASM. This documentation is not a security audit.
:::

For issue reports use synthetic fixtures only. Never include real endpoints with credentials, addresses, txids, keys, wallet/operation identifiers, database backups, PCZTs, raw transaction bytes or sensitive logs. Follow the [contribution privacy policy](../contributing.md).

Endpoint construction defaults to offline recovery. In component construction, omitting `recovery` selects online recovery when a light client is present; this discloses recorded transaction queries to that endpoint. Select `recovery: { mode: 'offline' }` to prevent recovery network requests. Startup rebroadcast is separately opt-in and binds stored consent to exact bytes and route identity, with durable retry limits. No startup path requests secrets, signer authorization or proving material. See [recovery consent](operations.md#choose-startup-network-behavior).

## Logging

zcash.js writes no logs; see [Logging](platforms.md#logging) for what that covers and
its two exceptions.
