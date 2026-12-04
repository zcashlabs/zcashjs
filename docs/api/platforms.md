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

**Errors.** A proof (or `downloadProvingParameters`) fails with a `ZcashError` (stage
`proving`), never the platform's own error: a `fetch` that rejects (iOS's "Could not
connect to the server.", Node's `TypeError: fetch failed`) or a body that breaks off comes
back coded like the rest. Branch on `code`, then `retryable` and `recovery`; `detail` says
which step failed:

| `code` | `detail` | When | `retryable` | `recovery` |
| --- | --- | --- | --- | --- |
| `ASSET_UNAVAILABLE` | `NETWORK_ERROR` | No network, the connection refused or dropped, or the body broke off mid-download. A browser reports a host without CORS the same way | `true` | `none` |
| `ASSET_UNAVAILABLE` | `HTTP_STATUS` | The host answered 408, 425, 429 or 5xx | `true` | `none` |
| `ASSET_UNAVAILABLE` | `HTTP_STATUS` | Any other error status, such as 404 or 403: check `baseUrl` | `false` | `configure` |
| `ASSET_UNAVAILABLE` | `FILE_ERROR` | The `directory` cannot be read or written: permissions, no space, a file in its place | `false` | `configure` |
| `ASSET_UNAVAILABLE` | none | A missing package file, a browser response with no body, or `downloadedProving` options on React Native | `false` | `configure` |
| `ASSET_INTEGRITY` | `SIZE_MISMATCH` | A downloaded body shorter or longer than the pinned length | `false` | `configure` |
| `ASSET_INTEGRITY` | `DIGEST_MISMATCH` | A downloaded body of the right length with another SHA-256 | `false` | `configure` |
| `ASSET_INTEGRITY` | none | An installed file that does not match the pins, or a `-sapling-params` package for other parameters than the SDK's | `false` | `configure` |
| `ABORTED` | none | The caller's `signal` cancelled it | `false` | `none` |

A network failure keeps the `.part` file, so retrying when the device is back online resumes
it. Bytes that fail the integrity check are deleted and never used: a mirror that keeps
serving them needs fixing, so retrying the same `baseUrl` will not help. Nothing unverified
is ever renamed into place. The SDK does not attach the platform's error as `cause` (its
errors carry fixed text only); log `detail` instead.

```ts
import { downloadProvingParameters, isZcashError } from '@zcashlabs/zcash.js';

export async function prepareOrExplain(directory: string): Promise<string> {
  try {
    await downloadProvingParameters({ directory });
    return 'ready';
  } catch (error) {
    if (!isZcashError(error)) throw error;
    if (error.code === 'ABORTED') return 'cancelled';
    if (error.retryable) return 'offline: try again when connected';
    if (error.detail === 'FILE_ERROR') return 'cannot write the parameter directory';
    return 'the parameter host or its files are wrong: check baseUrl';
  }
}
```

**First run.** About 51 MB is a large download on a phone plan. Before the first Sapling
send, tell the user, suggest Wi-Fi, and download ahead of time rather than in the middle of a
send: `downloadProvingParameters` on React Native and Node. Show progress by counting the
bytes that pass through the `fetch` you give it. The download reads only `ok`, `status`,
`headers` and `body` (or `arrayBuffer()` without a body) of each response, so a wrapper that
counts the chunks it reads needs no stream classes, which Hermes lacks:

```ts
import { downloadProvingParameters } from '@zcashlabs/zcash.js';

// The `fetch` the download takes, and the part of a response body it reads. Neither names
// DOM types, which React Native's own TypeScript config does not have.
type Fetch = NonNullable<Parameters<typeof downloadProvingParameters>[0]['fetch']>;
type Body = { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(reason?: unknown): Promise<void> } };

const TOTAL = 47_958_396 + 3_592_860;

export async function prepareProving(directory: string, streamingFetch: Fetch,
  onProgress: (fraction: number) => void, signal?: AbortSignal) {
  let received = 0;
  const counting: Fetch = async (input, init) => {
    const response = await streamingFetch(input, init);
    const reader = (response as { body?: Body | null }).body?.getReader();
    if (!reader) return response;
    const read = async () => {
      const chunk = await reader.read();
      if (!chunk.done) {
        received += chunk.value?.byteLength ?? 0;
        onProgress(Math.min(received / TOTAL, 1));
      }
      return chunk;
    };
    const body: Body = { getReader: () => ({ read, cancel: reason => reader.cancel(reason) }) };
    return { ok: response.ok, status: response.status, headers: response.headers, body,
      arrayBuffer: () => response.arrayBuffer() } as unknown as typeof response;
  };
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

The two packages change together: an over-the-air update (expo-updates, CodePush) must
not change their version. See [upgrading](upgrading.md) for the `runtimeVersion` setup,
and for the wallet database across SDK versions.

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
  `transformer.allowOptionalDependencies: true` in `metro.config.js`.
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

The plugin of an `-android` or `-ios` package checks only that platform: the `-android`
build never looks at the iOS deployment target, and the `-ios` build leaves the app's
Android settings, `reactNativeArchitectures` among them, as they are.

Tested versions: CI packs the SDK and the native package, installs them into the
repository's Expo example, and runs its offline device checks (viewing keys, memory and
encrypted wallets, reopening) on an Android 14 (API 34) `x86_64` emulator and an iOS
simulator, with two Expo SDKs:

| Expo SDK | React Native | Android | iOS |
| --- | --- | --- | --- |
| 53 (the minimum) | 0.79 | API 34 emulator | Simulator, Xcode 16.4 |
| 58 | 0.88 | API 34 emulator | Simulator, Xcode 26 |

CI also builds a bare React Native 0.79 app (community CLI autolinking, no Expo) for
release and runs it on the same Android emulator and iOS simulator. Versions in between
are expected to work but are not tested, and neither are physical devices.

On iOS the native package ships its own privacy manifest, `PrivacyInfo.xcprivacy`, in a
`ZakuraNativePrivacy` resource bundle that CocoaPods adds to the app; Xcode includes it
in the app's privacy report. It declares no tracking and no collected data: the library
sends nothing to its authors, only the requests the app makes to the servers it
chooses. It declares the two categories of required-reason APIs the library's bundled
SQLite calls on the wallet database: file timestamps (`stat`, `fstat`, `lstat`; reason
`C617.1`, files inside the app's containers) and disk space (`statfs`, `fstatfs`, which
SQLite calls to read the file system type and read-only flag of the volume it writes
to; reason `E174.1`). The packaging check derives these categories from the library's
undefined symbols, so the manifest follows the library. An app that keeps the wallet outside its containers, for example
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
runs waits for it asynchronously. Network calls finish on a native network thread, and
releasing the proving parameters runs on the file thread. The other stateless calls run
on the JavaScript thread, because the binding API they share with the WebAssembly build
is synchronous: on another thread the JavaScript thread would still wait for them. Most
are short (address and key parsing, hashing small inputs, starting a network call).
Some grow with their input: decoding a light-server message (up to its message limit,
4 MiB at most), opening a viewing key, and parsing, combining or redacting a PCZT (up to
the size the app allows). A large PCZT can take noticeable time on a low-end Android
device, so avoid handling one during an animation.

Storage is a directory in app storage, given as an absolute path:
`{ kind: 'native-filesystem', path, encryptionKey? }`. Paths for storage and proving
must start with `/`. The SDK creates the storage directory but not its parent: a path whose
parent is missing or is a file fails with `INVALID_ARGUMENT`, not `STORAGE_ERROR`. Keep the wallet and the proving parameters out of the documents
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

```ts react-native
import { createWalletClient, downloadProvingParameters, nativeProving } from '@zcashlabs/zcash.js';
import { noBackupDirectory } from '@zcashlabs/zcash.js-native';
import { fetch } from 'expo/fetch';

export async function openOnDevice(key: Uint8Array) {
  const directory = noBackupDirectory();
  await downloadProvingParameters({ directory: `${directory}/zcash-params`, fetch });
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
key fails with `STORAGE_KEY_MISMATCH`): move the directory aside rather than delete it,
then create the wallet again and recover the account. Do this only when the key is gone
(the read resolves `null`; on Android that includes an item expo-secure-store can no longer
decrypt), not when reading it fails while the device is locked (see
[a wallet without a readable key](react-native-wallet.md#a-wallet-without-a-readable-key)). An app that kept its wallet in the documents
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
finishes; calls queued behind it do not run, and results still on their way are dropped.
The reloaded app then reopens the same wallet. If the old runtime is still in a long call,
such as a proof, opening waits for it, up to 30 seconds, before failing with `STORAGE_BUSY`.
A voting proof still running when its wallet closes does not hold the wallet that long:
closing waits up to 10 seconds for it, then leaves it to end on its own, unable to read or
write an encrypted wallet's files, and drops its result. The reload also releases what the
old JavaScript held natively and can no longer release itself: its gRPC calls and streams
are cancelled, its viewing-key and PCZT handles are freed, and its voting drivers are
cancelled and their results dropped. `DevSettings.reload()` does nothing in a Release
build, so test reloading in a Debug build.

Cancellation works with React Native's own `AbortController` and `AbortSignal` (checked on
React Native 0.88). On Node, an `AbortSignal` wrapped in a `Proxy` is refused with
`INVALID_ARGUMENT` (detail `SIGNAL_PROXY`); pass the signal itself. On React Native the
SDK combines signals itself instead of calling `AbortSignal.any`: React Native 0.87 and
later implement it in JavaScript and keep every combined signal reachable from its
sources until one aborts, so each wallet call would stay in memory until `close()`.

The React Native build installs these globals when the engine lacks them or has a
nonconforming one. They are app-wide, so other code in the app sees them too:

- `TextDecoder` (UTF-8 with `fatal`, `ignoreBOM` and `stream`, and windows-1252 for the
  `ascii`, `latin1` and `windows-1252` labels) and `TextEncoder`. They stay global because
  `@zcashlabs/zcash.js-voting` uses them.

Nothing else is installed. The SDK keeps its own `structuredClone` and async-iteration key,
and does not need `AbortSignal` `reason` or `throwIfAborted`. On legacy Hermes, which has no
`Symbol.asyncIterator`, the SDK's streams use the `'@@asyncIterator'` key that Babel's
`for await` falls back to: iterate them with `for await`, not
`stream[Symbol.asyncIterator]()`, and write the streams of a custom light transport as
`async function*` generators.

The native package also replaces React Native's partial `URL` and `URLSearchParams` with
`react-native-url-polyfill` when it loads, if the app's `URL` is incomplete (React Native's
own throws "not implemented" for `hostname`, `pathname` and `port`). This is app-wide too.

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
its `AbortSignal`. React Native has no JavaScript API for this; a small Expo module
provides one (see [App lifecycle and background sync](#ios-finish-in-a-background-task)).
Work still in progress when the app is suspended continues when it returns, though its
network calls may by then fail with `TIMEOUT` or a transport error.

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

### App lifecycle and background sync

Phones stop apps that are not on screen: iOS suspends one seconds after it leaves the
foreground, and Android may stop it at any time. A wallet app therefore syncs while it is
in the foreground, closes the wallet when it leaves, and catches up in short background
passes that the OS schedules. Progress is saved as blocks are scanned, so a sync that is
stopped, by the app or by the OS, continues from there the next time.

#### Foreground: `watchSync` and `close` with `AppState`

Open the wallet and run `watchSync` while `AppState` is `active`. On `background`, abort
the sync and `await wallet.close()`; on `active`, open the wallet again and restart
`watchSync`. Ignore `inactive`: iOS reports it for the app switcher, Control Center and
incoming calls, and the app usually comes straight back. Closing, rather than only
stopping the sync, releases the wallet's file locks (required in an App Group
container, see above), lets a background pass open the wallet, and leaves nothing open
if the OS ends the suspended app. The [React Native wallet](react-native-wallet.md#wallet-module)
module follows the same pattern, together with secret storage, restore and sends.

```ts
import type { SyncStatus, WalletClient } from '@zcashlabs/zcash.js';

// In the app: `import { AppState } from 'react-native'`.
declare const AppState: {
  currentState: string;
  addEventListener(type: 'change', listener: (state: string) => void): { remove(): void };
};

/** Keeps the wallet open and syncing while the app is in the foreground, and closed otherwise. */
export class ForegroundWallet {
  private wallet: WalletClient | undefined;
  private sync: AbortController | undefined;
  private transition: Promise<void> = Promise.resolve();
  private readonly subscription: { remove(): void };

  constructor(
    private readonly open: () => Promise<WalletClient>,
    private readonly render: (status: SyncStatus) => void,
    private readonly failed: (error: unknown) => void,
    // On iOS, finish the close in a background task (see below).
    private readonly keepAlive: (work: () => Promise<void>) => Promise<void> = work => work(),
  ) {
    this.subscription = AppState.addEventListener('change', state => {
      if (state === 'active') this.queue(() => this.start());
      else if (state === 'background') this.queue(() => this.keepAlive(() => this.stop()));
    });
    if (AppState.currentState === 'active') this.queue(() => this.start());
  }

  /** The open wallet; undefined while the app is in the background. */
  get current() { return this.wallet; }

  async dispose() {
    this.subscription.remove();
    this.queue(() => this.stop());
    await this.transition;
  }

  private async start() {
    if (this.wallet) return;
    const wallet = await this.open();
    const controller = new AbortController();
    this.wallet = wallet;
    this.sync = controller;
    void (async () => {
      try {
        for await (const status of wallet.watchSync({ signal: controller.signal })) this.render(status);
      } catch (error) {
        if (!controller.signal.aborted) this.failed(error);
      }
    })();
  }

  private async stop() {
    const wallet = this.wallet;
    if (!wallet) return;
    this.wallet = undefined;
    this.sync?.abort();
    this.sync = undefined;
    await wallet.close(); // finishes accepted work at a safe point, then releases the files
  }

  // One transition at a time: a quick return to the app waits for the close to finish
  // instead of opening the wallet while it is still closing (STORAGE_BUSY).
  private queue(step: () => Promise<void>) {
    this.transition = this.transition.then(step).catch(this.failed);
  }
}
```

Code that uses the wallet takes it from `current` each time instead of keeping it. A
payment's `wait()` fails with `CLOSED` when the wallet closes; this does not affect the
payment. After reopening, find it with `wallet.operations.list()` and continue with
`wallet.operations.resume({ operationId })` (see [operations](operations.md#reopen-and-discover-work)).
`close()` waits for a proof in progress, which can take longer than iOS allows in the
background, so ask the user to stay in the app until a send has been broadcast. It waits
at most 30 seconds, then stops the wallet's runtime and rejects with `TIMEOUT` (see
[errors and lifecycle](errors-lifecycle.md#cancel-a-read)).
`ForegroundWallet` runs in this repository's tests, against the native library in a
simulated React Native environment with a stand-in `AppState`
(`tests/react-native/guide-modules.check.js`).

#### iOS: finish in a background task

iOS gives an app about 30 seconds after it leaves the foreground only if the app asks,
with `UIApplication.beginBackgroundTask(withName:expirationHandler:)`, and React Native
has no JavaScript API for it. A small [Expo module](https://docs.expo.dev/modules/get-started/)
provides one. Create a local module in the app with `npx create-expo-module@latest --local`
(here named `background-time`), keep its iOS part, and replace its Swift module with:

```swift
import ExpoModulesCore
import UIKit

public class BackgroundTimeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BackgroundTime")
    Events("onExpire")

    // Starts a background task and resolves with its identifier (0 if iOS refuses one).
    AsyncFunction("begin") { (name: String, promise: Promise) in
      DispatchQueue.main.async {
        var task = UIBackgroundTaskIdentifier.invalid
        task = UIApplication.shared.beginBackgroundTask(withName: name) {
          // Time is up: tell JavaScript to abort, then end the task, as iOS requires.
          self.sendEvent("onExpire", ["task": task.rawValue])
          UIApplication.shared.endBackgroundTask(task)
        }
        promise.resolve(task.rawValue)
      }
    }

    Function("end") { (task: Int) in
      DispatchQueue.main.async {
        UIApplication.shared.endBackgroundTask(UIBackgroundTaskIdentifier(rawValue: task))
      }
    }
  }
}
```

and its `index.ts` with `export default requireNativeModule<BackgroundTimeModule>('BackgroundTime')`,
declaring `begin`, `end` and the `onExpire` event on `BackgroundTimeModule` (a
`NativeModule` from `expo`). Then wrap work that must finish in it:

```ts
// In the app: `import { Platform } from 'react-native'` and
// `import BackgroundTime from './modules/background-time'`.
declare const Platform: { OS: string };
declare const BackgroundTime: {
  begin(name: string): Promise<number>;
  end(task: number): void;
  addListener(event: 'onExpire', listener: (event: { task: number }) => void): { remove(): void };
};

/** Runs work in an iOS background task; its signal aborts when iOS ends the task. */
export async function inBackgroundTime<T>(name: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  if (Platform.OS !== 'ios') return work(controller.signal);
  const task = await BackgroundTime.begin(name);
  let expired = false;
  const subscription = BackgroundTime.addListener('onExpire', event => {
    if (event.task !== task) return;
    expired = true;
    controller.abort();
  });
  try {
    return await work(controller.signal);
  } finally {
    subscription.remove();
    if (!expired && task !== 0) BackgroundTime.end(task);
  }
}
```

Pass `work => inBackgroundTime('wallet-close', () => work())` as the `ForegroundWallet`
`keepAlive` above, or pass the signal to a sync or send that should finish after the
user leaves. When the task expires, iOS suspends the app right after the handler, so the
abort is best effort: work still running continues when the app returns, though its
network calls may by then fail with `TIMEOUT` or a transport error. The Swift module and
its JavaScript have not been built in this repository's CI; check them in your app.

#### Background passes: `expo-background-task`

To catch up while the app is in the background, schedule a periodic task with Expo's
[`expo-background-task`](https://docs.expo.dev/versions/latest/sdk/background-task/),
which uses WorkManager on Android and `BGTaskScheduler` on iOS (its config plugin adds
the iOS `processing` background mode). The OS decides when it runs: at most every 15
minutes on Android, when iOS sees fit, and only with enough battery and a network. In
the task, open the wallet, run one sync with a time limit, and close it:

```ts
import { isZcashError } from '@zcashlabs/zcash.js';
import type { WalletClient } from '@zcashlabs/zcash.js';

// In the app: `import * as BackgroundTask from 'expo-background-task'` and
// `import * as TaskManager from 'expo-task-manager'`.
declare const BackgroundTask: {
  BackgroundTaskResult: { Success: number; Failed: number };
  registerTaskAsync(name: string, options?: { minimumInterval?: number }): Promise<void>;
};
declare const TaskManager: { defineTask(name: string, task: () => Promise<number>): void };

const WALLET_SYNC = 'wallet-sync';

/** Call at the top level of the app's entry file: the OS may start the app only to run the task. */
export function defineWalletSync(open: () => Promise<WalletClient>, inForeground: () => boolean, budgetMs = 60_000) {
  TaskManager.defineTask(WALLET_SYNC, async () => {
    if (inForeground()) return BackgroundTask.BackgroundTaskResult.Success; // the open wallet syncs
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    let wallet: WalletClient | undefined;
    try {
      wallet = await open(); // STORAGE_BUSY if another runtime has the wallet open
      await wallet.sync({ signal: controller.signal }); // a stopped pass keeps what it scanned
      return BackgroundTask.BackgroundTaskResult.Success;
    } catch (error) {
      return isZcashError(error) && error.code === 'ABORTED'
        ? BackgroundTask.BackgroundTaskResult.Success
        : BackgroundTask.BackgroundTaskResult.Failed;
    } finally {
      clearTimeout(timer);
      await wallet?.close().catch(() => undefined);
    }
  });
}

export async function scheduleWalletSync() {
  await BackgroundTask.registerTaskAsync(WALLET_SYNC, { minimumInterval: 15 }); // minutes
}
```

`inForeground` can be `() => foregroundWallet.current !== undefined`. A pass syncs to
the current tip; a wallet that is far behind needs many passes, so the first sync
belongs in the foreground. iOS may end the task before the time limit, which suspends
the app mid-pass; the next pass or foreground sync continues. Keep proving and sending
out of background tasks.

#### Android: a foreground service for a long first sync

A sync that should keep going after the user leaves the app, such as the first sync of a
restored wallet, needs a foreground service on Android: it keeps the app's process, and
with it the JavaScript thread that drives the sync, running, and shows a notification
while it does. React Native and the SDK do not include one: add it with a library or a
small native module (an Expo module, as above, can declare it). Its requirements, per
Android's [foreground service types](https://developer.android.com/develop/background-work/services/fg-service-types):

- The service type `dataSync` (`android:foregroundServiceType="dataSync"`), with the
  `FOREGROUND_SERVICE` and `FOREGROUND_SERVICE_DATA_SYNC` permissions, and
  `POST_NOTIFICATIONS` (asked at runtime from Android 13) for the notification to show.
- Start it while the app is visible, for example when the user taps "Sync now": from
  Android 12 an app [cannot start a foreground service from the background](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start).
- From Android 15 (target SDK 35), `dataSync` services may run 6 hours in 24, after which
  Android calls `Service.onTimeout` and the service must stop. Stop it when the sync
  reaches its target, or when the user cancels; abort the sync with its signal.

[Doze](https://developer.android.com/training/monitoring-device-state/doze-standby)
(screen off, unplugged and still for a while) suspends network access and defers
WorkManager jobs to short maintenance windows, and a foreground service is not exempt.
A sync left running overnight therefore stalls, with `TIMEOUT` or transport errors,
until the device wakes; it continues afterwards. Exemption from battery optimization
avoids this, but Google Play allows only some kinds of apps to ask for it.

#### Data and battery for the first sync

A wallet downloads and trial-decrypts every block from its birthday to the tip. The
server sends compact blocks: the shielded outputs and actions of each block, without
transparent data or proofs. Their size depends on when the blocks were mined. An
estimate, from 56 samples of 100 to 200 mainnet blocks each fetched from `zec.rocks` in
December 2026 (not a full download):

- Recent blocks (since late 2023, height 2,200,000 on) are about 0.2–0.5 KB each: about
  0.4 MB per day of history (1,152 blocks a day), or about 150 MB a year.
- From mid-2022 to late 2023 (heights about 1,700,000–2,200,000) the chain carried heavy
  shielded spam: most samples averaged 5–115 KB a block, and the range comes to about
  14 GB.
- Before mid-2022, about 0.2–0.3 KB a block, about 0.3 GB in all.

So a wallet created recently, with a birthday near the tip, downloads megabytes to a few
hundred megabytes, while a mnemonic restored with a birthday before mid-2022 (or
`'fullScan'`) downloads about 15 GB and trial-decrypts every output in it, which keeps
the CPU busy for a long time. Proving parameters add about 51 MB, once.

Sync speed was measured on a desktop, not a phone, in December 2026: a new wallet with
one mnemonic account, its birthday at height 3,636,000, synced to an explicit target
2,000 blocks later from `zec.rocks` (about 12 ms away), on a shared 8-thread Intel Core
i7-4770K with a SATA SSD (ext4). Each figure is one run, so take them as a rough guide:

| Runtime and storage | Blocks per second | Opening a new wallet |
| --- | --- | --- |
| React Native native library (host build), `memory` | about 740 | 0.6 s |
| React Native native library (host build), `native-filesystem` | about 390 | 0.4 s |
| Node (WebAssembly), `memory` | about 245–275 | 0.9–1.0 s |
| Node (WebAssembly), `node-filesystem` | about 200–240 | 0.9–1.3 s |

Sync commits each batch of up to 1,000 blocks in one transaction, and streams the next
batch while it scans the current one; a new wallet's database is written in one
transaction. On `native-filesystem` the run above made 59 `fsync` calls in all. At these
speeds a year of recent history (about 420,000 blocks) takes about 18–35 minutes on a
desktop. A phone is slower, and
blocks with many shielded outputs (the 2022–2023 spam) take far longer per block, since
trial decryption, not storage, then sets the pace. Battery use on a phone has not been
measured.

Give the birthday the user's wallet really has, as late as possible
(see [accounts](accounts-signers.md#recover-an-existing-mnemonic-account)). Before a large
first sync, check the connection with `@react-native-community/netinfo`
(`details.isConnectionExpensive` is `true` on cellular data and metered Wi-Fi) and the
battery with `expo-battery` (`getPowerStateAsync()`: charging state and Low Power Mode),
and let the user choose to wait for Wi-Fi and power. While the user watches a long
foreground sync, `expo-keep-awake` stops the screen from locking, which would otherwise
send the app to the background.

### Tests with Jest

The SDK's React Native build and the native package's JavaScript are ES modules. React
Native's Jest preset does not transform `node_modules` beyond React Native's own
packages, so add `@zcashlabs` to the preset's `transformIgnorePatterns`:

```js
// jest.config.js
module.exports = {
  preset: '@react-native/jest-preset', // or 'jest-expo': add |@zcashlabs/.* to its pattern the same way
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|@zcashlabs)/)',
  ],
};
```

React Native 0.88 has no `react-native` Jest preset: install `@react-native/jest-preset`
(the React Native template lists it). Older React Native versions that still ship
`react-native/jest-preset.js` use `preset: 'react-native'` with the same
`transformIgnorePatterns`.

Jest has no native module. Mock the package the app installed (the SDK loads it on
import):

```js
jest.mock('@zcashlabs/zcash.js-native', () => ({ noBackupDirectory: () => '/tmp/zcash.js' }));
```

Without the mock, what happens depends on the platform the Jest preset emulates
(`jest-expo` and `jest-expo/ios` emulate iOS, `jest-expo/android` Android). A package
that ships that platform throws its `ZakuraNativeError` ("the native module is not in
the app") when the SDK is imported. A package built for the other platform only (an
`-android` build under iOS, or an `-ios` build under Android) does nothing on load, so
the import succeeds, and the SDK throws `RUNTIME_UNAVAILABLE` when code first needs the
native core. With the mock, the SDK imports on either platform, but code that needs the
native core (wallets, scanning, proving) cannot run under Jest. Mock the SDK calls your
components make, or test that logic on Node, where the SDK runs on WebAssembly.

### Native crash symbolication

A crash in the native core (a signal, or a Rust panic it cannot catch, such as one
during another panic) is reported in
`libzcashjs_bindings_native.so` on Android and in the app's own binary on iOS, where the
static library is linked. A panic the core catches does not crash the app: it fails the
call (see [native panics](errors-lifecycle.md#native-panics-on-react-native)). The packaged
libraries carry no debug information. Their symbol files are in a symbols package of the
same version, which an app never installs:

| Your app installs | Symbols package |
| --- | --- |
| `@zcashlabs/zcash.js-native`, `-native-android` or `-native-ios` | `@zcashlabs/zcash.js-native-symbols` |
| `@zcashlabs/zcash.js-native-voting`, `-native-voting-android` or `-native-voting-ios` | `@zcashlabs/zcash.js-native-voting-symbols` |

Fetch the one for the version your app ships as a tarball, outside the app:

```sh
# In the app: the version of the native package it ships.
version=$(node -p "require('@zcashlabs/zcash.js-native/package.json').version")
cd "$(mktemp -d)"
npm pack "@zcashlabs/zcash.js-native-symbols@$version"
tar -xzf zcashlabs-zcash.js-native-symbols-*.tgz   # into package/
```

It holds `symbols/android/<abi>/libzcashjs_bindings_native.so` (each Android library as
linked, with its symbol table and line tables) and
`symbols/ios/aarch64-apple-ios/libzcashjs_bindings_native.a` (the iOS device library as
built, with its line tables). Its `native-build.json` lists each symbol file's SHA-256
and, on Android, its GNU build-id under `symbols`, and the SHA-256 of each library the
native packages ship under `libraries`: the same entries as `artifacts` in the
`native-build.json` of the native package your app installed.

On Android the packaged `.so` is stripped, so `android.ndk.debugSymbolLevel` and the
crash reporters' Gradle plugins, which work from the libraries the app packs, find no
symbols for it, and frames show as addresses. Each library carries a GNU build-id
(`readelf -n libzcashjs_bindings_native.so`), which crash reports record and which
matches it to its symbol file in `package/symbols/android`. To upload them:

- Play Console: zip the ABI directories (`arm64-v8a/libzcashjs_bindings_native.so`,
  `x86_64/…`) together with the app's own native symbols, if it has any (the
  `native-debug-symbols.zip` that `debugSymbolLevel` writes), and upload the zip under the
  app version's **Downloads** tab in App bundle explorer.
- Firebase Crashlytics: set `nativeSymbolUploadEnabled true` and
  `unstrippedNativeLibsDir` to the `package/symbols/android` directory in the release
  build type's `firebaseCrashlytics` block, then run
  `./gradlew app:uploadCrashlyticsSymbolFileRelease`.
- Sentry: `sentry-cli debug-files upload --org ORG --project PROJECT package/symbols/android`.
  Sentry matches the files by build-id.

On iOS the app's dSYM covers the core's function names: Xcode makes it when it archives
the app (Debug Information Format "DWARF with dSYM File", the Release default), and it
takes them from the library's symbol table. Upload the app's dSYM as usual
(Crashlytics' `upload-symbols` run script, `sentry-cli debug-files upload`, or App Store
Connect). The names are mangled Rust symbols (`_R…`, `_ZN…`): Sentry demangles them,
and `rustfilt` does by hand. The dSYM has no file and line numbers for the core, since
the packaged library has no line tables. Look a frame up in the symbols package's
device library with Xcode's tools instead. For a frame `zb_call + 12`:

```sh
cd package/symbols/ios/aarch64-apple-ios
# The Rust code is one object; the archive's other members are C code (SQLite, ring) and Rust's builtins.
object=$(ar t libzcashjs_bindings_native.a | grep '^zcashjs_bindings_native-.*\.rcgu\.o$')
ar x libzcashjs_bindings_native.a "$object"
# nm prints Mach-O names with a leading underscore, which crash reports leave out.
start=$(nm --defined-only "$object" | awk '$3 == "_zb_call" { print $1 }')
atos -o "$object" -arch arm64 "$(printf '0x%x' $((0x$start + 12)))"
# zb_call (in zcashjs_bindings_native-….rcgu.o) (ffi.rs:191)
```

The function's code is the same in the app as in this object, so its offset is too.
To get file and line numbers in the app's dSYM itself, build the native package yourself
(see [building the React Native packages](building-locally.md#react-native)).

### Store submission

What the SDK and its native package bring to an app's App Store and Google Play
submission. This describes the library; it is not legal advice, and the answers for the
whole app, which also contains your code and other libraries, are yours.

#### iOS privacy manifest

The native package's privacy manifest covers the library (see
[above](#react-native)): no tracking, no collected data, and the required-reason APIs its
SQLite uses. Xcode merges it into the app's privacy report.

#### iOS export compliance

App Store Connect asks every app about its use of encryption, unless the app's
`Info.plist` answers with
[`ITSAppUsesNonExemptEncryption`](https://developer.apple.com/documentation/bundleresources/information-property-list/itsappusesnonexemptencryption)
(in Expo, `ios.config.usesNonExemptEncryption` in the app config). What the library does:

- It implements TLS itself (rustls with the `ring` library: AES-GCM, ChaCha20-Poly1305,
  ECDHE) for HTTPS gRPC and, in the voting build, for the voting round driver's HTTPS
  requests, instead of Apple's networking APIs. `fetch`, when you pass one, is the app's.
- It encrypts the wallet files with AES-256-GCM when the app gives a key
  ([at-rest encryption](wallet-runtime.md#encrypt-storage-at-rest)).
- Zcash itself encrypts payment data: note and memo encryption uses ChaCha20-Poly1305,
  alongside signatures, hashes and zero-knowledge proofs.

These are standard algorithms, used in addition to the encryption in Apple's operating
system, so the app cannot claim to use only Apple's encryption, and in App Store Connect's
terms it uses encryption that is not exempt unless the app's own review finds an
exemption that applies. Apple then asks for documentation: a French encryption
declaration if the app is distributed in France, and possibly a year-end
self-classification report to the US Bureau of Industry and Security. See Apple's
[export compliance overview](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance)
and
[documentation requirements](https://developer.apple.com/help/app-store-connect/reference/app-information/export-compliance-documentation-for-encryption).

#### Google Play Data safety

Play counts data as collected when the app sends it off the device, to the developer's
servers or anyone else's ([Data safety help](https://support.google.com/googleplay/android-developer/answer/10787469)).
The SDK sends only the requests the app's calls make, to the servers the app
configures, and nothing else: no analytics, telemetry or crash reports, no device
identifiers, and nothing to zcash.js's authors. The library writes no logs (see
[Logging](#logging)). What leaves the device:

- To the lightwalletd or JSON-RPC endpoints the app passes: block and chain-state
  requests (heights), the wallet's transparent addresses (balance, UTXO and history
  queries), the IDs of transactions it looks up, and the signed transactions it
  broadcasts. Never seeds, spending keys, viewing keys, shielded addresses or memos in
  the clear (memos travel only encrypted inside transactions).
- To the proving-parameter host, when the app calls `downloadProvingParameters`:
  requests for the two parameter files (`download.z.cash` unless the app passes
  `baseUrl`).
- With voting or private retrieval, requests to their servers: see voting's
  [Network privacy](voting.md#network-privacy) and [Private retrieval](private-retrieval.md).

Every server also sees the device's IP address. Transparent addresses and transactions
are financial information about the user: if the app uses transparent receivers or
sends, declare them under Play's Financial info category as your review decides. All of
this is encrypted in transit when every endpoint is `https://`.

#### Store policies for wallets

- Apple's [App Review Guidelines 3.1.5, Cryptocurrencies](https://developer.apple.com/app-store/review/guidelines/):
  wallet apps must come from a developer enrolled as an organization, not an
  individual; apps may not mine on the device; exchanges and other trading need the
  licenses of the regions they serve; apps may not pay cryptocurrency for tasks such as
  downloading other apps.
- Google Play's [Blockchain-based Content policy](https://support.google.com/googleplay/android-developer/answer/13607354)
  covers cryptocurrency exchanges and software wallets, and its
  [Financial Services policy](https://support.google.com/googleplay/android-developer/answer/9876821)
  requires every app with financial features to complete the Financial features
  declaration in Play Console. Play may ask for proof of compliance with local
  licensing rules.

#### App size

The native core is one library per platform. Sizes of the 1.0.0-rc.2 libraries,
stripped as the packages ship them:

| Native library | Wallet build | Voting build |
| --- | --- | --- |
| Android `arm64-v8a` `.so` | 17.9 MiB (8.7 MiB compressed) | 26.1 MiB (12.8 MiB compressed) |
| Android `x86_64` `.so` | 17.1 MiB (8.4 MiB compressed) | 26.7 MiB (12.7 MiB compressed) |
| iOS device static library (`ios-arm64`) | 24.2 MiB | 37.5 MiB |
| iOS simulator static library (`arm64` + `x86_64`) | 46.7 MiB | 73.6 MiB |

- Android: a device installs one ABI. Play's app bundle delivery sends only the device's
  ABI; an APK built for both carries both. The Android Gradle plugin stores native
  libraries uncompressed in the APK by default (from `minSdkVersion` 23), so the installed
  size grows by about the `.so` size, while the download is compressed. The compressed
  sizes above are gzip's, an estimate of that download, not Play's figure.
- iOS: the static library is linked into the app's executable, which grows by less than
  the archive: the archive's code and data sections total about 17.4 MiB (wallet) and
  25.3 MiB (voting), and the linker drops the parts the app does not reach. The
  simulator library is never in a store build. App Store Connect reports the actual
  download and install sizes for each device after upload; the linked size has not been
  measured here.
- The proving parameters (about 51 MB) are downloaded at run time, not shipped in the app.
- The SDK's JavaScript grows the app's Hermes bytecode bundle as well. A minimal app (one
  empty component) bundled by Metro for release (`dev: false`, minified) and compiled with
  that React Native version's `hermesc -O` grows by about 626 KiB of bytecode (305 KiB
  gzipped) on React Native 0.79 and about 744 KiB (346 KiB gzipped) on 0.88 when it
  imports the 1.0.0-rc.2 SDK. The native package's own JavaScript (the module binding and
  `react-native-url-polyfill`) comes on top.

The sizes are from CI's build of the libraries (the "Size report" step of the React
Native workflow prints the unstripped sizes), stripped with the packaging script's
`llvm-strip --strip-unneeded` (Android) and `--strip-debug` (iOS). They change with
each version.

### Light-client transports

The native library speaks gRPC over HTTP/2 itself, so React Native connects to standard
lightwalletd servers (for example `https://testnet.zec.rocks:443` or
`https://zec.rocks:443`) directly, like Node: no gRPC-Web proxy and no special `fetch`.
Queries and block streams both work. The SDK encodes the messages; the native library
carries them. It reuses one connection per server, closes it after 30 seconds unused, and
applies the same deadlines, limits and cancellation as the other transports.

TLS uses Mozilla's root certificates, built into the native library (`webpki-roots`), not
the device's trust store. They are the same on every device and app, and change only
when the app ships a new release of the native package. The native transport ignores
the device's trust and network settings:

- CAs installed by MDM or by the user are not trusted, and the app's trust settings
  (such as Android's Network Security Config) do not apply. Certificate revocation is
  not checked.
- System and per-network proxies (HTTP proxies, PAC files, VPN apps that work as a
  proxy) are not used: connections go straight to the server.

For a server behind a private CA, or a network that requires a proxy, use gRPC-Web with a
custom `fetch` (`transportOptions.fetch`, below): the platform's networking stack honors
these settings. The voting engine's own HTTP (see
[Voting](voting.md)) uses the same TLS and has the same limits; give voting a `fetch`
for the same workaround. A plain `http://` endpoint uses HTTP/2 without TLS, as gRPC
clients do; mobile platforms may block cleartext traffic.

A server name with several addresses (IPv6 and IPv4) is connected to as Happy Eyeballs
(RFC 8305) does: the addresses are tried in parallel, each 250 ms after the last, so a
network with broken IPv6 reaches the server over IPv4 without waiting out the call.

gRPC-Web endpoints keep working: passing `transportOptions.fetch` selects gRPC-Web on
every platform, including React Native. React Native's default `fetch` cannot stream.
Queries work with it, but block streams need a streaming implementation such as
`expo/fetch`. Without one, streaming calls fail with `RUNTIME_UNAVAILABLE`.

`expo/fetch` also works in a bare React Native app once Expo modules are installed
(`npx install-expo-modules@latest`, then `npx expo install expo`). Any `fetch` works whose
responses have a `ReadableStream` `body` that yields `Uint8Array` chunks. The `fetch`
options take the exported `FetchLike` type, the part of `fetch` the SDK uses, which
`expo/fetch` and the global `fetch` both satisfy.

The SDK asks `fetch` not to follow redirects (`redirect: 'error'`). React Native's
default `fetch` ignores that and follows them natively. The SDK then refuses the
response, with `TRANSPORT_ERROR`, when the `fetch` reports a redirect (`redirected`) or a
final `url` other than the one requested; the default `fetch` reports the final URL. A
custom `fetch` that follows redirects and reports neither cannot be checked: configure
the endpoint's final URL. The native gRPC transport does not follow redirects.

The refusal comes after the redirect, so the redirect target has already received the
request. React Native's `fetch` (0.79 through 0.88) is whatwg-fetch over React Native's
`XMLHttpRequest`, which has no `redirect` setting: `'manual'` and `'error'` are dropped
like `'follow'`, and the platform's HTTP stack follows the redirect (OkHttp on Android,
`NSURLSession` on iOS). On Android the target receives the request's headers, those from
the `headers` callback included (OkHttp drops only `Authorization` on a redirect to
another host). React Native's iOS networking replaces a redirected request's headers
with the cookies for the new URL, so there the headers are not resent. On both, a 307 or
308 resends the POST body: the JSON-RPC request or gRPC-Web message, for a broadcast the
raw transaction. `expo/fetch` (Expo SDK 53) also takes no `redirect` option. Configure
the endpoint's final URL, and put credentials in `headers` only for an endpoint you
trust not to redirect. The native gRPC transport (no `transportOptions.fetch`) sends
nothing to a redirect target.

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
`break`s does this). The SDK cancels a native stream that has gone unread for 5 minutes,
which closes its connection stream; reading it after that fails with `TIMEOUT`. This
applies on every Hermes version: legacy Hermes has no `FinalizationRegistry`, so the SDK
cannot notice a dropped iterator, and Hermes V1 (React Native 0.84 and later) runs a
finalizer only after a garbage collection finds the iterator, which can take a long time.

#### Native gRPC connection keepalive

A phone that moves between Wi-Fi and cellular, or sleeps its radio, can leave the native
transport's HTTP/2 connection half-open: nothing arrives and nothing fails. The native
library therefore sends an HTTP/2 PING after 15 seconds without hearing from the server,
whether or not a call is open, and closes the connection if the server doesn't answer
within 10 seconds. Its calls then fail with a `retryable` `TRANSPORT_ERROR` (gRPC
`UNAVAILABLE`) instead of waiting out their deadline, an open `streamMempool` ends with
that error instead of hanging, and the next call opens a new connection. Retry the call,
or open the stream again. A call that ends because the server sent a GOAWAY, for any
reason, fails with the same retryable error.

A call that reuses a connection that has been quiet for 3 seconds sends a PING at once,
so the first call after a network change fails within about 10 seconds.

lightwalletd (grpc-go) closes a connection that receives more than three PINGs within
5 minutes while the server itself sends nothing. So while a stream stays silent, such as
`streamMempool` between transactions, the library sends three PINGs, then one every
5 minutes 10 seconds. A connection that dies after that is found within about 5 minutes
20 seconds. If a server still closes a connection for too many PINGs, the library sends
that server at most one PING every 5 minutes 10 seconds for the rest of the process.

Node's transport does the same within what `@grpc/grpc-js` allows; see
[Node gRPC connection keepalive](#node-grpc-connection-keepalive) for where the two
differ.

## Node gRPC connection keepalive

A laptop that sleeps or changes networks, or a NAT or load balancer that drops an idle
flow, can leave the Node transport's HTTP/2 connection half-open: nothing arrives and
nothing fails. The Node transport (`@grpc/grpc-js`) therefore sends an HTTP/2 PING every
15 seconds while a call is open, and closes the connection if the server doesn't answer
within 10 seconds. Its calls then fail with a `retryable` `TRANSPORT_ERROR` (gRPC
`UNAVAILABLE`) instead of waiting out their deadline, an open `streamMempool` ends with
that error instead of hanging, and the next call opens a new connection. Retry the call,
or open the stream again. A call that ends because the server sent a GOAWAY, for any
reason, fails with the same retryable error.

This follows the timing of [React Native's native gRPC transport](#native-grpc-connection-keepalive)
as closely as `@grpc/grpc-js` allows. It differs in these ways:

- `@grpc/grpc-js` sends a PING 15 seconds after the previous one was answered, whatever
  the server sent in between, rather than after 15 seconds without hearing from the
  server.
- It sends no PINGs while no call is open; lightwalletd (grpc-go) counts those against
  the client. A call that reuses a connection left unused for a full 15-second interval
  sends a PING at once, so a dead one fails within 10 seconds. Otherwise a call on a dead
  connection fails within 25 seconds, before the default 30-second deadline. The native
  transport also checks idle connections, and any connection quiet for 3 seconds when a
  call reuses it.
- lightwalletd closes a connection that receives more than three PINGs within 5 minutes
  while the server itself sends nothing. The native transport sends three PINGs, then one
  every 5 minutes; `@grpc/grpc-js` cannot change its pace that way. So `streamMempool`,
  which stays silent between transactions, gets a connection of its own that sends a
  PING every 5 minutes 10 seconds from the start. A mempool stream whose connection dies
  is found within about 5 minutes 20 seconds, where the native transport finds it within
  25 seconds while the stream is new.
- Any other call on the shared connection that waits about a minute with nothing from
  the server would exceed that limit. With the default `timeoutMs` (30 seconds) none
  does. With a longer one, lightwalletd may close the connection with a GOAWAY
  (`ENHANCE_YOUR_CALM`), and the call fails with the retryable error.

When a server closes a connection for too many PINGs, the transport sends that server at
most one PING every 5 minutes 10 seconds for the rest of the process, as the native
transport does. `@grpc/grpc-js` also logs one line about it to standard error
(`rejected by server because of excess pings`).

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
with a fixed code, also prints one line to the process's standard error, which neither
Android nor iOS records in the system log (a debugger attached to the app shows it). That
line names only the source file and line of the panic, never its message, which could
hold wallet data: the native core replaces Rust's default panic handler, which prints
the message, when the app first calls it. The handler is process-wide, so it also
applies to panics in any other Rust library in the app.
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
