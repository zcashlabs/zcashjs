# Security and privacy

::: tip Proposed Contract
Keep spending secrets out of wallet SQLite and ordinary backups. Treat viewing keys, history, addresses, memos, PCZTs and operation records as sensitive even when they cannot spend funds.
:::

## Data paths

Applications own mnemonic generation, backup and input collection. Supplied secret bytes are copied into the authority domain; memory signers expose only opaque authority. Best-effort clearing cannot erase every JS copy, string, garbage-collected allocation or crash artifact. WASM and workers are not secure enclaves and cannot defend against malicious application code in the same trust domain.

Wallet storage includes viewing authority, recovery metadata and financial history. Node filesystem storage supports [authenticated at-rest encryption](wallet-runtime.md#encrypt-storage-at-rest) with a key the application supplies; without that key, or with OPFS, the files are plaintext. No persistent spending-secret vault is established. Exporting a UFVK/UIVK requires explicit disclosure acknowledgment; outgoing recovery is limited by key policy and available transaction data.

On React Native, [Secrets](react-native-wallet.md#secrets) shows where to keep the mnemonic and the storage key: the Keychain or Keystore, with the accessibility class background work needs, and the mnemonic behind biometrics.

## Network disclosure

Public address/UTXO requests reveal addresses and their grouping. Transaction fetches reveal interest in a txid. Sync ranges/timing reveal activity patterns. Broadcast links a connection with transaction bytes. A proxy adds an observer; tokens correlate requests. No viewing or spending keys should be sent just to obtain chain data. No automatic provider failover or remote proving fallback may broaden disclosure.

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

Pin the canonical artifact manifest digest through trusted application configuration and verify the complete executable closure before execution as required by [H1.1](host-contract.md#h1-1-negotiation-before-authority) (Node and browsers; see below for React Native), choose endpoint and storage policy, keep credentials out of browser bundles and diagnostics, and protect the application against injected code. Parameter caches are integrity-checked on every retrieval. Runtime entropy must fail closed when unavailable; mnemonic generation remains outside zcash.js.

Manifest pinning does not apply to React Native. Its build loads no WebAssembly runtime
and fetches no executable artifact, so it has no manifest to pin: the bundle carries
only a placeholder in its place (`https://react-native.invalid/zakura/manifest.json`
with an all-zero digest). The native core is compiled into the app from the native
package (each package's `native-build.json` lists the SHA-256 of its libraries). Pin
the SDK and the native package to one exact version in the app's lockfile, which
records their npm integrity hashes, and review changes to them like other native code.

::: info Requires Qualification
Protocol validation, timing behavior, RNG wiring, asset integrity, storage recovery, redaction and signer review require dedicated security/functional evidence. Source timing caveats are not resolved by compiling to WASM. This documentation is not a security audit.
:::

For issue reports use synthetic fixtures only. Never include real endpoints with credentials, addresses, txids, keys, wallet/operation identifiers, database backups, PCZTs, raw transaction bytes or sensitive logs. Follow the [contribution privacy policy](../contributing.md).

Endpoint construction defaults to offline recovery. In component construction, omitting `recovery` selects online recovery when a light client is present; this discloses recorded transaction queries to that endpoint. Select `recovery: { mode: 'offline' }` to prevent recovery network requests. Startup rebroadcast is separately opt-in and binds stored consent to exact bytes and route identity, with durable retry limits. No startup path requests secrets, signer authorization or proving material. See [recovery consent](operations.md#choose-startup-network-behavior).

## Logging

zcash.js writes no logs. The built SDK (`dist/`, for Node, browsers and React Native)
and the React Native native packages' JavaScript make no `console` calls, and the native
core installs no logger, so nothing it does reaches the browser console, `logcat` or
the iOS unified log. Errors are returned to the app with fixed messages and codes, never
keys, addresses, amounts or server responses (see [Errors](errors-lifecycle.md)). Two
exceptions write to standard error, outside those logs: on Node, the
`ZCASHJS_NODE_SECURITY` process warning names the running Node version; and a Rust
panic in the native core, which the SDK reports to the app as `RUNTIME_UNAVAILABLE`
with a fixed code, is also printed by Rust's default panic handler to the process's
standard error, which neither Android nor iOS records in the system log (a debugger
attached to the app shows it).
What the app itself logs, and what a crash reporter it adds collects, is up to the app.
