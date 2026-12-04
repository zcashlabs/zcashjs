# Node, browser and React Native setup

| Capability | Node | Browser | React Native |
| --- | --- | --- | --- |
| Package imports | Node 22.23.4+, 24.22.1+ or 26.12.1+ (older Node 22.3+ runs with a `ZCASHJS_NODE_SECURITY` warning) | ESM bundler with modern WebAssembly support | Metro, React Native 0.79+ or Expo SDK 53+ (New Architecture), Hermes |
| Zakura core | WebAssembly | WebAssembly | Native library (`@zcashlabs/zcash.js-native` or another [native package](#react-native)) |
| Public queries | HTTP JSON-RPC | HTTP JSON-RPC with CORS | HTTP JSON-RPC |
| Light queries | Native gRPC (optional `@grpc/grpc-js`) | gRPC-Web endpoint with CORS | Native gRPC (HTTP/2, in the native library); gRPC-Web with a supplied `fetch` |
| Durable wallet storage | `node-filesystem` on Linux with `/usr/bin/flock` | `browser-opfs` in a secure context | `native-filesystem` in app storage |
| At-rest encryption | Yes | Yes (`browser-opfs`) | Yes |
| Disposable wallet | `memory` | `memory` | `memory` |
| Wallet execution | Worker threads | Dedicated workers | Native threads (one owner thread per runtime) |
| Proving parameters | Downloaded on first use into a cache directory, or [`-sapling-params`](#proving-parameters) | Fetched on first use from a host the app names, or [`-sapling-params`](#proving-parameters) assets | App directory (`downloadProvingParameters`), verified natively |

Lossless numeric RPC parsing uses `JSON.parse` reviver `context.source` when the engine provides it and an equivalent strict parser otherwise; cancellation uses `AbortSignal.any` or an equivalent fallback. A browser with WebAssembly alone is not sufficient for wallets.

Omit `runtime` to use the bundled baseline engine. Prefer-threaded mode requires a separately pinned threaded runtime. Threaded browser execution additionally needs cross-origin isolation and `SharedArrayBuffer`; check your COOP/COEP, CORS, worker, and content-security policies together. Baseline remains the explicit fallback where permitted by configuration.

The baseline runtime ships inside the package. Node reads it locally; browser bundlers must emit and serve it with the application. The Sapling proving parameters do not ship with the SDK: see [proving parameters](#proving-parameters). Runtime assets remain hash-checked before execution. Custom remote runtime overrides use the loader's accepted authenticated URLs. The loader runs verified bytes and manages worker staging; applications should not import an arbitrary downloaded wallet script themselves. The [runtime profile](https://github.com/zcashlabs/zcashjs/blob/main/src/runtime/wallet-profile.ts) is the source of accepted runtime identities and compatibility values.

The clean consumer check uses a Vite application build with `assetsInlineLimit: 0`
and a non-root deployment base. Deploy its entire generated asset directory.
Library-mode builds that inline assets are not equivalent and are not qualified.
The single import does not mean a single JavaScript file: WASM and workers remain
separate lazy assets within the same installed npm package (and so do the proving
parameters from `@zcashlabs/zcash.js-sapling-params`, if the app uses it).

Do not open the same wallet storage concurrently from multiple processes or tabs. Always close wallets on an orderly shutdown. OPFS data is origin-scoped and can be removed with browser site data; memory storage disappears at shutdown.

A [runnable Vite browser starter](https://github.com/zcashlabs/zcashjs/tree/main/examples/browser)
includes the asset configuration and an offline OPFS wallet check.

## Proving parameters

Sapling proofs (sending from or to Sapling, shielding to Sapling) need the Sapling proving
parameters: `sapling-spend.params` (47,958,396 bytes) and `sapling-output.params`
(3,592,860 bytes), about 51 MB together. Ironwood-only wallets never load them. The SDK
package does not include them; a wallet gets them the first time a proof needs them:

| Platform | Where they come from | Where they stay |
| --- | --- | --- |
| Node (`proving` omitted) | Downloaded on first use | `$XDG_CACHE_HOME/zcash.js/sapling-params`, else `~/.cache/zcash.js/sapling-params`; later wallets read them from there without a request |
| Browser (`proving` omitted) | Fetched on first use | Memory, for that wallet (the browser's HTTP cache may keep the responses) |
| React Native | `downloadProvingParameters({ directory })`, before the first proof | The app directory given to `nativeProving({ directory })` |
| Any (Node, browser) | `@zcashlabs/zcash.js-sapling-params`, with `proving: packagedProving(saplingParams)` | The installed package (Node) or the bundler's emitted assets (browser): no download |

**Host.** Downloads come from `https://download.z.cash/downloads/` (the Zcash project's
download server) unless a `baseUrl` names another: a mirror or the app's own copy of the two
files, an `https:` URL ending in `/` (or `http:` on `localhost`, `127.0.0.1` or `[::1]`, for
development). The SDK fetches `baseUrl` + file name. Whatever the host, the files are checked
against the SDK's pinned lengths and SHA-256s, so a mirror cannot change them. The host sees
the device's IP address and when it downloads the parameters, which suggests that the wallet
is about to make a Sapling proof; it sees no keys, addresses or transactions. Self-host or
use the package to avoid that request.

```ts
import { createWalletClient, downloadedProving } from '@zcashlabs/zcash.js';

export function openWallet(path: string) {
  return createWalletClient('https://testnet.zec.rocks:443', {
    network: 'testnet',
    storage: { kind: 'node-filesystem', path },
    // Omitting proving is the same as downloadedProving() with these defaults.
    proving: downloadedProving({ directory: '/var/cache/my-app/zcash-params', baseUrl: 'https://params.example.com/zcash/' }),
  });
}
```

**Browsers.** `download.z.cash` sends no CORS headers, so a browser cannot read the files
from it: a browser wallet that omits `proving` fails its first Sapling proof with
`ASSET_UNAVAILABLE`. Serve the two files with the app (or from a host that allows the app's
origin) and pass `proving: downloadedProving({ baseUrl })`, or install
`@zcashlabs/zcash.js-sapling-params` and let the bundler emit them. `directory` is refused in
browsers (`INVALID_ARGUMENT`).

**Resume.** On Node and React Native, a download writes `<file>.part` and renames it into
place once the whole file has the pinned length and SHA-256. An interrupted or cancelled
download (`signal`, which ends it with `ABORTED`) keeps the `.part` file; the next attempt
resumes it with an HTTP `Range` request, or starts over if the server ignores the range.
Bytes that fail the check are deleted. Files already present and valid are not downloaded
again. Browser fetches do not resume.

**Errors.** A proof (or `downloadProvingParameters`) fails with:

- `ASSET_UNAVAILABLE` when the files cannot be fetched: no network, an HTTP error, a host
  without CORS in a browser, a missing package file, or `downloadedProving` options on React
  Native. Retry when the device is online; nothing unverified was kept.
- `ASSET_INTEGRITY` when a downloaded or installed file does not match the pinned length and
  SHA-256 (a broken mirror, a truncated or changed file), or the `-sapling-params` package is
  for other parameters than the SDK's pins. The bad bytes are not used; a download deletes them.
- `ABORTED` when the caller's `signal` cancels it.

**First run.** About 51 MB is a large download on a phone plan. Before the first Sapling
send, tell the user, suggest Wi-Fi, and download ahead of time rather than in the middle of a
send: `downloadProvingParameters` on React Native and Node. Show progress by counting the
bytes that pass through the `fetch` you give it. The download reads only `ok`, `status`,
`headers` and `body` (or `arrayBuffer()` without a body) of each response, so a wrapper that
counts the chunks it reads needs no stream classes, which Hermes lacks:

```ts
import { downloadProvingParameters } from '@zcashlabs/zcash.js';

const TOTAL = 47_958_396 + 3_592_860;

export async function prepareProving(directory: string, streamingFetch: typeof fetch,
  onProgress: (fraction: number) => void, signal?: AbortSignal) {
  let received = 0;
  const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await streamingFetch(input, init);
    const reader = response.body?.getReader();
    if (!reader) return response;
    const read = async () => {
      const chunk = await reader.read();
      if (!chunk.done) {
        received += chunk.value.byteLength;
        onProgress(Math.min(received / TOTAL, 1));
      }
      return chunk;
    };
    const body = { getReader: () => ({ read, cancel: (reason?: unknown) => reader.cancel(reason) }) };
    return { ok: response.ok, status: response.status, headers: response.headers, body,
      arrayBuffer: () => response.arrayBuffer() } as unknown as Response;
  }) as typeof fetch;
  await downloadProvingParameters({ directory, fetch: counting, ...(signal ? { signal } : {}) });
}
```

A resumed download starts counting from zero; files already in place are not fetched and
add nothing. Keep the download in the foreground or retry it later: it resumes where it
stopped.

**Offline and air-gapped.** `@zcashlabs/zcash.js-sapling-params` carries the two files and
their SHA-256s (also as `SHA256SUMS`); with `proving: packagedProving(saplingParams)` a wallet
never downloads them (see its [README](https://github.com/zcashlabs/zcashjs/tree/main/packages/sapling-params)).
The SDK uses the package only when it is passed this way. `packagedProving` refuses a package
whose hashes are not the SDK's pins, and each load is checked again. Alternatively, copy the
two files (from the package, or a directory filled by `downloadProvingParameters` on a
connected machine) into the offline machine's directory: `downloadedProving({ directory })`
finds them valid and makes no request.

```ts
import { createWalletClient, packagedProving } from '@zcashlabs/zcash.js';
import { saplingParams } from '@zcashlabs/zcash.js-sapling-params';

export function openOffline(path: string) {
  return createWalletClient('https://testnet.zec.rocks:443', {
    network: 'testnet',
    storage: { kind: 'node-filesystem', path },
    proving: packagedProving(saplingParams),
  });
}
```

A custom `proving` (`LocalProvingOptions` with its own `loadAsset`) works as before; its bytes
are checked against the same pins.

## React Native

Install the SDK and one native package. The app imports the SDK, `@zcashlabs/zcash.js`, and
from the native package only `noBackupDirectory()` (see storage below):

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native@next
```

Use the `next` tag for both: a bare `@zcashlabs/zcash.js` resolves an older version
without React Native support, which then conflicts with the native package's exact peer
pin.

The SDK's optional dependency `@grpc/grpc-js` (with `protobufjs`) is the Node gRPC
transport. npm installs it in a React Native app too, but nothing loads it there: Metro
bundles the SDK's React Native build, which uses the native library's gRPC instead. It
stays an optional dependency so that a plain `npm install` on Node keeps working; npm has
no way to install a dependency for Node but not for React Native. It costs only install
time and space. To leave it out, install with `npm install --omit=optional` (or
`npm ci --omit=optional`), which leaves out every optional dependency in the app's tree,
not only this one.

The native core comes in six packages built from the same source:

| | Android and iOS | Android only | iOS only |
| --- | --- | --- | --- |
| Wallets | `@zcashlabs/zcash.js-native` | `@zcashlabs/zcash.js-native-android` | `@zcashlabs/zcash.js-native-ios` |
| Wallets plus [voting](voting.md#react-native) | `@zcashlabs/zcash.js-native-voting` | `@zcashlabs/zcash.js-native-voting-android` | `@zcashlabs/zcash.js-native-voting-ios` |

Install exactly one package per platform: a two-platform package, or the Android
and/or iOS package. Never two for the same platform: the Expo plugin and the package's
JavaScript refuse that. After changing which native package the app has, rebuild the
native app. The app imports none of them and needs no code change: the SDK loads
whichever is installed. With none installed, the first call that needs the native core
(such as `defineNetwork` or `createWalletClient`) fails with `RUNTIME_UNAVAILABLE`,
naming the package to add. It skips only the packages that are not installed: an error
inside an installed one (a missing file, a module the app's Jest setup does not
transform, a native module that fails to install) is thrown as it is when the SDK is
imported, rather than reported later as `RUNTIME_UNAVAILABLE`. They are optional peer
dependencies of `@zcashlabs/zcash.js` (`peerDependenciesMeta` marks each one
`optional`), so:

- Metro must keep `allowOptionalDependencies` on, because the SDK's React Native build
  `require`s all six packages and skips the ones that are missing. Expo's Metro config
  does; in a bare React Native app whose preset does not, set
  `resolver.allowOptionalDependencies: true` in `metro.config.js`.
- Install the native package you use as a direct dependency of the app, as the commands
  above do. npm, pnpm and Yarn Plug'n'Play do not install an optional peer for you.

The native packages hold the prebuilt Zakura core (an iOS XCFramework and Android
libraries for `arm64-v8a` and `x86_64`, as each package's platforms require) and a C++
TurboModule, so it needs the
New Architecture and iOS 15.1+ / Android API 24+. The minimum is React Native 0.79,
the first version that registers the iOS module through its module provider. With Expo
that means SDK 53 or newer (React Native 0.79); SDK 52 ships React Native 0.76. Both
packages must have the same version. With Expo, add the native package you installed to
`plugins` and use a development build; Expo Go cannot load native modules. Expo SDK 53
and newer already target iOS 15.1 or later, so the app needs no `deploymentTarget`
setting. The plugin refuses an app that turns the New Architecture off on a platform it
builds (`newArchEnabled: false` at the top level, under `ios` or `android`, or in
`expo-build-properties`), an iOS deployment target below 15.1, or an Android
`minSdkVersion` below 24, as the app config or `expo-build-properties` sets them. It also
limits the Android build to the 64-bit ABIs. Bare React Native apps set
`reactNativeArchitectures=arm64-v8a,x86_64` in `android/gradle.properties`. 32-bit Android
devices are not supported.

Tested versions: CI packs the SDK and the native package, installs them into the
repository's Expo example, and runs its offline device checks (viewing keys, memory and
encrypted wallets, reopening) on an Android 14 (API 34) `x86_64` emulator and an iOS
simulator, with two Expo SDKs:

| Expo SDK | React Native | Android | iOS |
| --- | --- | --- | --- |
| 53 (the minimum) | 0.79 | API 34 emulator | Simulator, Xcode 16.4 |
| 58 | 0.88 | API 34 emulator | Simulator, Xcode 26 |

Versions between them are expected to work but are not tested, and neither are bare
React Native apps (outside the parity and Hermes checks) or physical devices.

On iOS the native package ships its own privacy manifest, `PrivacyInfo.xcprivacy`, in a
`ZakuraNativePrivacy` resource bundle that CocoaPods adds to the app; Xcode includes it
in the app's privacy report. It declares no tracking and no collected data: the library
sends nothing to its authors, only the requests the app makes to the servers it
chooses. It declares the two categories of required-reason APIs the library's bundled
SQLite calls on the wallet database: file timestamps (`stat`, `fstat`, `lstat`; reason
`C617.1`, files inside the app's containers) and disk space (`statfs`, `fstatfs`, which
SQLite calls to read the file system type and read-only flag of the volume it writes
to; reason `E174.1`). An app that keeps the wallet outside its containers, for example
in a folder the user picked, adds reason `3B52.1` for file timestamps to its own
manifest.

Metro selects the React Native build through the package's `react-native` field and
export condition. It contains no WebAssembly and never loads the package's WebAssembly
files: the wallet engine (`dist/src/runtime/assets/wallet`, about 21 MB) and the codec
capsules (`dist/src/runtime/*-capsule.mjs`, about 5 MB) still install with the SDK, because
npm cannot leave files out of a package per platform, but Metro does not bundle them. (A
separate runtime package would not help: npm installs dependencies, optional ones included,
on every platform, and Node and browser installs would need it anyway.) The same JavaScript glue that drives the
WebAssembly build calls the native library, which runs the same Rust core. Results,
errors and storage behavior match the other platforms, and a native/WebAssembly parity
suite checks this. Wallet calls (storage, scanning, proving, signers) run on the
wallet's native thread, and proving-parameter file reads and checks on a native file
thread, so none of them blocks the JavaScript thread; a call made while a scan or proof
runs waits for it asynchronously. Short stateless calls (codecs, address and key
parsing, hashing small inputs) run on the JavaScript thread.

Storage is a directory in app storage, given as an absolute path:
`{ kind: 'native-filesystem', path, encryptionKey? }`. Paths for storage and proving
must start with `/`. Keep the wallet and the proving parameters out of the documents
directory: iOS backs it up to iCloud and to computer backups, and Android Auto Backup
copies it (Expo apps allow backups unless `android.allowBackup` is `false`). The native
package's `noBackupDirectory()` returns a directory the OS keeps and never backs up,
creating it if needed:

- iOS: `Library/Application Support/zcash.js`, marked with `NSURLIsExcludedFromBackupKey`
  (which covers everything inside it). Unlike `Library/Caches`, the system does not
  delete it to free space.
- Android: `zcash.js` in the app's `noBackupFilesDir`, which Auto Backup and
  device-to-device transfer always leave out, whatever the app's backup rules say.

It is a plain path (no `file://` scheme). Import it from the native package the app
installed (`@zcashlabs/zcash.js-native`, `-native-voting`, or their `-android` and `-ios`
builds); the app needs a native rebuild after upgrading to a version that has it.

```ts
import { createWalletClient, downloadProvingParameters, nativeProving } from '@zcashlabs/zcash.js';
import { noBackupDirectory } from '@zcashlabs/zcash.js-native';

export async function openOnDevice(key: Uint8Array, streamingFetch: typeof fetch) {
  const directory = noBackupDirectory();
  await downloadProvingParameters({ directory: `${directory}/zcash-params`, fetch: streamingFetch });
  return createWalletClient('https://testnet.zec.rocks:443', {
    network: 'testnet',
    storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: key },
    proving: nativeProving({ directory: `${directory}/zcash-params` }),
  });
}
```

Keeping both out of backups matters for three reasons:

- About 51 MB of proving parameters that can be downloaded again do not belong in
  backed-up storage: Apple's data storage guidelines forbid it, and App Review rejects
  apps that do it.
- The wallet database holds viewing keys, transaction history and memos. A backup
  copies it off the device, in plaintext unless the wallet uses `encryptionKey`.
- The key of an encrypted wallet usually stays in the Keychain or Keystore of the
  device that made it (a `ThisDeviceOnly` Keychain item; Android Keystore keys never
  leave the device). A database restored on another device comes back without its
  key, and opening it fails with `STORAGE_KEY_MISMATCH`.

A new or restored device therefore starts without the wallet: the app
[recovers the account](accounts-signers.md#recover-an-existing-mnemonic-account) from
its mnemonic (or its viewing key, for a view-only account) and syncs again. That
restores what the chain holds: funds, received notes and mined transactions. It does not
restore what only the old wallet database held: the
[operation journal](operations.md#reopen-and-discover-work) and every payment's local
state, such as proposals under review, signed transactions not yet broadcast, retained
payment state and idempotency keys. A payment broadcast before the move
appears only once it is mined, as ordinary history; one signed but never broadcast is
gone, and its inputs stay spendable. Before a user moves to a new device, let pending
payments complete, or abandon them. Handle a
wallet directory the app has no key for the same way, for example one an earlier
version left in a backed-up directory and a restore brought back (opening it with a new
key fails with `STORAGE_KEY_MISMATCH`): remove the directory, then create the wallet
again and recover the account. Do this only when the key is gone (the Keychain or
Keystore has no such item), not when reading it fails while the device is locked. An app that kept its wallet in the documents
directory moves the wallet directory, while no wallet has it open, into
`noBackupDirectory()`; the files do not record their location.

Other locations work if the app handles backups itself. Expo's `Paths.cache`
(`Library/Caches` on iOS, the cache directory on Android) is never backed up and suits
the proving parameters, but not the wallet: the system may delete it when storage runs
low, so call `downloadProvingParameters` before proving in each session (it skips files
that are present and valid, and downloads missing ones). For a directory under the
documents or files directory, set `NSURLIsExcludedFromBackupKey` on it on iOS, and on
Android exclude it in the app's backup rules (`android:fullBackupContent` up to Android
11, `android:dataExtractionRules` from Android 12) or turn backups off with
`android:allowBackup="false"` (`android.allowBackup: false` in an Expo app config). The
Expo plugin leaves these app settings alone. Expo's directories are `file://` URIs
(`Paths.cache.uri` in current `expo-file-system`, `FileSystem.cacheDirectory` in older
versions), which are refused with `INVALID_ARGUMENT`; strip the scheme first:

```ts
export function appDirectory(directoryUri: string): string {
  // 'file:///data/user/0/app/cache/' -> '/data/user/0/app/cache'
  return decodeURI(directoryUri.replace(/^file:\/\//, '')).replace(/\/$/, '');
}
```

The storage directory holds `wallet.db`, its rollback journal and `owner.lock`, like Node. With a 32-byte key the
files use the [Node encryption format](wallet-runtime.md#encrypt-storage-at-rest), so
an encrypted wallet can move between Node and a device. Keep the key in the Keychain
or Keystore, as [Secrets](react-native-wallet.md#secrets) shows.

Proving parameters are not in the JavaScript bundle. Place `sapling-spend.params` and
`sapling-output.params` in an app directory (see above), or let `downloadProvingParameters` fetch
them into one. Then pass `proving: nativeProving({ directory })`. The native library
checks each file's length and SHA-256 when a proof needs it, and the parameters never
pass through JavaScript.

Give `downloadProvingParameters` a streaming `fetch` such as `expo/fetch`. Its chunks go
straight to the file. React Native's default `fetch` cannot stream: it hands over each
file whole (about 47 MB for the spend parameters) as base64 text, which is decoded and
copied again, so the JavaScript heap peaks well above 100 MB, enough to end the app on a
low-memory Android device. Its `signal` cancels the download with `ABORTED` and keeps the
`.part` file, which the next call resumes with a `Range` request. It downloads from
`https://download.z.cash/downloads/` unless `baseUrl` names a mirror or the app's own copy.
Size, host, resume, errors and the first-run experience are covered in
[proving parameters](#proving-parameters).

`nativeProving` is exported from every entry but works only on React Native: elsewhere
`nativeProving(...)` returns options without error, but a proof made with them fails.
`downloadProvingParameters` also works on Node (it fills the directory with `node:fs`) and
fails with `RUNTIME_UNAVAILABLE` in browsers. On React Native, `downloadedProving` and
`packagedProving` options fail the proof with `ASSET_UNAVAILABLE`: use `nativeProving`.

Reloading the JavaScript bundle (Fast Refresh, `DevSettings.reload()`, `Updates.reloadAsync()`
or an over-the-air update) destroys the native runtimes the old JavaScript runtime created.
Each closes its wallets, releasing their directories, as soon as the call it is running
finishes; results still on their way are dropped. The reloaded app then reopens the same
wallet. If the old runtime is still in a long call, such as a proof, opening waits for it,
up to 30 seconds, before failing with `STORAGE_BUSY`.

Cancellation works with React Native's own `AbortController` and `AbortSignal` (checked on
React Native 0.88). On Node, an `AbortSignal` wrapped in a `Proxy` is refused with
`INVALID_ARGUMENT` (detail `SIGNAL_PROXY`); pass the signal itself. On React Native the
SDK combines signals itself instead of calling `AbortSignal.any`: React Native 0.87 and
later implement it in JavaScript and keep every combined signal reachable from its
sources until one aborts, so each wallet call would stay in memory until `close()`.

The React Native build installs these globals when the engine lacks them or has a
nonconforming one. They are app-wide, so other code in the app sees them too:

- `Symbol.asyncIterator` (Hermes has none), as `Symbol.for('Symbol.asyncIterator')`.
- `TextDecoder` (UTF-8 with `fatal`, `ignoreBOM` and `stream`, and windows-1252 for the
  `ascii`, `latin1` and `windows-1252` labels) and `TextEncoder`.
- `structuredClone`, for the plain data the SDK passes.
- On React Native 0.86 and older, whose `abort-controller` polyfill predates abort
  reasons: `AbortController.prototype.abort` is wrapped to record the reason, and
  `AbortSignal.prototype.reason`, `AbortSignal.prototype.throwIfAborted` and
  `AbortSignal.abort` are added.

The native package also replaces React Native's partial `URL` and `URLSearchParams` with
`react-native-url-polyfill` when it loads.

The repository's [Expo example](https://github.com/zcashlabs/zcashjs/tree/main/examples/react-native)
runs offline checks on a device: viewing keys, memory and encrypted wallets, and reopening.
It builds against the repository checkout (`file:` dependencies and a locally built native
package), so run it from a clone rather than copying it into another project. Its
`App.js` keeps its wallets and parameters under `noBackupDirectory()`. For a wallet module
to copy into an app, with secret storage and `AppState` handling, see
[React Native wallet](react-native-wallet.md).

Voting on React Native needs a voting build of the native library
(`@zcashlabs/zcash.js-native-voting` or its single-platform packages), installed instead
of the wallet build and set up the same way; see
[Coin-holder voting](voting.md#react-native).

### Storage directories, file protection and background work

The SDK creates a storage directory that does not exist yet with mode `0700`. An existing
directory must belong to the app's user, must not be a symlink, and must be closed to
group and other users: the wallet database is plaintext unless you pass a key. Otherwise
opening fails with `STORAGE_ERROR` and `detail: 'STORAGE_DIRECTORY_UNSAFE'`. Directories
made with `NSFileManager` or `expo-file-system` are usually `0755`, so pass a path that
does not exist yet (for example a `wallet` subdirectory) and let the SDK create it.

iOS data protection decides when the wallet's files can be read. Files of the class
`NSFileProtectionComplete` cannot be opened while the device is locked, so a sync, query
or proof that runs in the background after the user locks the device fails with
`STORAGE_ERROR`. App files default to `NSFileProtectionCompleteUntilFirstUserAuthentication`,
which allows background access after the first unlock. If the app raises its default to
`NSFileProtectionComplete` (the Data Protection entitlement), set the wallet directory and
the proving-parameter directory to `completeUntilFirstUserAuthentication` (for example
with `FileManager.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ...)`)
before the wallet creates its files, or stop wallet work when
`UIApplication.protectedDataWillBecomeUnavailableNotification` arrives.

iOS suspends an app a few seconds after it moves to the background, and with it a sync or
proof in progress. To let one finish, start a background task
(`UIApplication.beginBackgroundTask(withName:expirationHandler:)`) from native code before
the work, and end it when the work settles. When the task expires, abort the work through
its `AbortSignal`; React Native has no JavaScript API for this, so it takes a small native
module. Work still in progress when the app is suspended continues when it returns,
though its network calls may by then fail with `TIMEOUT` or a transport error.

While a wallet is open it holds a `flock` on `owner.lock`, and SQLite holds file locks
during a write. iOS terminates a suspended app (exception `0xdead10cc`) that holds a file
lock in a shared App Group container. Keep the wallet directory in the app's own
container, in `noBackupDirectory()` (under Application Support; not Documents, which is
backed up, as above). If it must live in an App Group container,
close the wallet (`await wallet.close()`) when `AppState` reports `background`, within a
background task, and open it again on `active`.

The native library keeps the Sapling proving parameters (about 51 MB) in memory only while
proofs use them: it releases them a minute after the last proof ends, or at once on
React Native's `AppState` `memoryWarning` event (deferred to the end of a proof in
progress). The next proof loads and verifies them again.

### Tests with Jest

The SDK's React Native build and the native package's JavaScript are ES modules. React
Native's Jest preset does not transform `node_modules` beyond React Native's own
packages, so add `@zcashlabs` to the preset's `transformIgnorePatterns`:

```js
// jest.config.js
module.exports = {
  preset: 'react-native', // or 'jest-expo': add |@zcashlabs/.* to its pattern the same way
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|@zcashlabs)/)',
  ],
};
```

Jest has no native module, so the native package throws when it loads (the SDK loads it
on import). Mock the package the app installed:

```js
jest.mock('@zcashlabs/zcash.js-native', () => ({ noBackupDirectory: () => '/tmp/zcash.js' }));
```

Without the mock, importing the SDK throws the native package's `ZakuraNativeError`
("the native module is not in the app"). With it, the SDK imports, but code that needs
the native core (wallets, scanning, proving) cannot run under Jest. Mock the SDK calls
your components make, or test that logic on Node, where the SDK runs on WebAssembly.

### Native crash symbolication

A crash in the native core (a Rust panic that aborts, or a signal) is reported in
`libzcashjs_bindings_native.so` on Android and in the app's own binary on iOS, where the
static library is linked. The packaged libraries carry no debug information, so what a
crash reporter shows depends on the platform.

On iOS the app's dSYM covers the core: Xcode makes it when it archives the app (Debug
Information Format "DWARF with dSYM File", the Release default), and it takes the Rust
function names from the library's symbol table. Upload the app's dSYM as usual
(Crashlytics' `upload-symbols` run script, `sentry-cli debug-files upload`, or App Store
Connect); the core needs nothing extra. The names are mangled Rust symbols (`_R…`,
`_ZN…`): Sentry demangles them, and `rustfilt` does by hand. File and line numbers
need the core's debug information at the app's link, which only a native package you
build yourself has (see
[building the React Native packages](building-locally.md#react-native)).

On Android the packaged `.so` is stripped, so `android.ndk.debugSymbolLevel` and the
crash reporters' Gradle plugins, which work from the libraries the app packs, find no
symbols for it, and frames show as addresses. Each library carries a GNU build-id
(`readelf -n libzcashjs_bindings_native.so`), which crash reports record and which
matches it to its unstripped copy: `symbols/android/<abi>/libzcashjs_bindings_native.so`
in the `cargo xtask build-mobile` output that built it (`native-build.json` lists each
symbol file's build-id under `symbols`). To upload them:

- Play Console: zip the ABI directories (`arm64-v8a/libzcashjs_bindings_native.so`,
  `x86_64/…`) together with the app's own native symbols, if it has any (the
  `native-debug-symbols.zip` that `debugSymbolLevel` writes), and upload the zip under the
  app version's **Downloads** tab in App bundle explorer.
- Firebase Crashlytics: set `nativeSymbolUploadEnabled true` and
  `unstrippedNativeLibsDir` to the `symbols/android` directory in the release build
  type's `firebaseCrashlytics` block, then run
  `./gradlew app:uploadCrashlyticsSymbolFileRelease`.
- Sentry: `sentry-cli debug-files upload --org ORG --project PROJECT symbols/android`.
  Sentry matches the files by build-id.

### Light-client transports

The native library speaks gRPC over HTTP/2 itself, so React Native connects to standard
lightwalletd servers (for example `https://testnet.zec.rocks:443` or
`https://zec.rocks:443`) directly, like Node: no gRPC-Web proxy and no special `fetch`.
Queries and block streams both work. The SDK encodes the messages; the native library
carries them. It reuses one connection per server, closes it after 30 seconds unused, and
applies the same deadlines, limits and cancellation as the other transports.

TLS uses Mozilla's root certificates, built into the native library (`webpki-roots`), not
the device's trust store. They are the same on every device and app. A certificate from a
private CA, or one a user installed on the device, is not trusted by this transport; use
gRPC-Web with a `fetch` for such a server. A plain `http://` endpoint uses HTTP/2 without
TLS, as gRPC clients do; mobile platforms may block cleartext traffic.

gRPC-Web endpoints keep working: passing `transportOptions.fetch` selects gRPC-Web on
every platform, including React Native. React Native's default `fetch` cannot stream.
Queries work with it, but block streams need a streaming implementation such as
`expo/fetch`. Without one, streaming calls fail with `RUNTIME_UNAVAILABLE`.

`expo/fetch` also works in a bare React Native app once Expo modules are installed
(`npx install-expo-modules@latest`, then `npx expo install expo`). Any `fetch` works whose
responses have a `ReadableStream` `body` that yields `Uint8Array` chunks.

The SDK asks `fetch` not to follow redirects (`redirect: 'error'`). React Native's
default `fetch` ignores that and follows them natively. The SDK then refuses the
response, with `TRANSPORT_ERROR`, when the `fetch` reports a redirect (`redirected`) or a
final `url` other than the one requested; the default `fetch` reports the final URL. A
custom `fetch` that follows redirects and reports neither cannot be checked: configure
the endpoint's final URL. The native gRPC transport does not follow redirects.

A fetch that cannot stream buffers each response in full before the SDK sees it. The
SDK refuses a declared `Content-Length` over the transport's limit before reading, and
checks the size after buffering. But a hostile server that omits the length can still
make the platform buffer a large body. Use a streaming fetch when you connect to
servers you do not trust.

The two transports name a mismatched endpoint. A gRPC-Web request that a standard
lightwalletd answers fails with `PROTOCOL_MISMATCH` and `detail: 'NATIVE_GRPC_ENDPOINT'`:
remove `transportOptions.fetch`. A native request that a gRPC-Web-only server answers
fails with `PROTOCOL_MISMATCH` and `detail: 'GRPC_WEB_ENDPOINT'`: pass a streaming
`fetch`.

Finish or `return()` the light client's streams (a `for await` loop that ends or
`break`s does this). Hermes has no `FinalizationRegistry`, so the SDK cannot notice a
dropped iterator. Instead it cancels a native stream that has gone unread for 5 minutes,
which closes its connection stream; reading it after that fails with `TIMEOUT`.

## Logging

zcash.js writes no logs. The built SDK (`dist/`, for Node, browsers and React Native)
and the React Native native packages' JavaScript make no `console` calls. (The
WebAssembly glue that `wasm-bindgen` generates for Node and browsers contains one
`console.warn`, for a deprecated way of calling its `initSync`, which the SDK never
uses; the React Native build has none.) The native core installs no logger, so nothing it does reaches the browser console, `logcat` or
the iOS unified log. Errors are returned to the app with fixed messages and codes, never
keys, addresses, amounts or server responses (see [Errors](errors-lifecycle.md)). Two
exceptions write to standard error, outside those logs: on Node, the
`ZCASHJS_NODE_SECURITY` process warning names the running Node version; and a Rust
panic in the native core, which the SDK reports to the app as `RUNTIME_UNAVAILABLE`
with a fixed code, is also printed by Rust's default panic handler to the process's
standard error, which neither Android nor iOS records in the system log (a debugger
attached to the app shows it).
What the app itself logs, and what a crash reporter it adds collects, is up to the app.

## Current limits

The package is an experimental prerelease. Endpoint factories default to mainnet, but require an explicit provider endpoint (see [wallet defaults](wallet-runtime.md#defaults)). It has no managed artifact hosting, persistent secret vault, database backup API, remote proving integration, or concrete hardware signer integration. Node filesystem, OPFS and React Native storage can be [encrypted at rest](wallet-runtime.md#encrypt-storage-at-rest) with an application-supplied key; memory storage is not encrypted.

The current persistent Node adapter is Linux-specific and uses the operating
system's `flock` utility for crash-safe ownership. macOS and Windows persistent
wallet storage are not qualified. Bundling the WASM does not change that existing
platform limit; the memory wallet has no filesystem-lock dependency.

Fresh wallet databases, reopening, and the [closed-wallet Linux backup/restore
procedure](operations.md#closed-wallet-backup-on-linux) have same-candidate tests. Historical database migration is not yet qualified; same-version reopen
tests are not evidence of upgrade compatibility for an older wallet database.

The complete live-browser send/receive round trip is not yet qualified.

On React Native, the device checks cover viewing, storage, encryption and reopening. A
live testnet sync and send on a device is not yet qualified. The native gRPC transport is
tested on Linux hosts, against local servers and a public testnet lightwalletd, but not yet
on iOS or Android devices. The legacy (bridge) architecture and Expo Go are not supported.

The GitHub Pages workflow checks documentation only. Run `npm run check` locally for linting and the Node test suite. Actual Firefox SDK and wallet-host checks are separate runnable checks; a passing bundle build is not a browser execution test. The [test guide](https://github.com/zcashlabs/zcashjs/blob/main/tests/README.md) describes which checks execute real native fixtures and which need external runtime/proving packages.
