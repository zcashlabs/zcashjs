# zcash.js native core for React Native

This is `@zcashlabs/zcash.js-native`, the wallet build for Android and iOS.

The native Zakura core for [`@zcashlabs/zcash.js`](https://github.com/zcashlabs/zcashjs) on React Native.
It holds the prebuilt Rust core (an iOS XCFramework and Android libraries for `arm64-v8a` and `x86_64`)
and a C++ TurboModule. Your app uses the SDK through `@zcashlabs/zcash.js`; on React Native it runs on this
package instead of WebAssembly, with the same results, errors and storage format. From this package the app
imports only `noBackupDirectory()`, for where to keep the wallet (see [Use](#use)).

It comes as six packages, all built from the same source:

| | Android and iOS | Android only | iOS only |
| --- | --- | --- | --- |
| Wallets | `@zcashlabs/zcash.js-native` | `@zcashlabs/zcash.js-native-android` | `@zcashlabs/zcash.js-native-ios` |
| Wallets plus [voting](https://zcashlabs.github.io/zcashjs/api/voting.html) | `@zcashlabs/zcash.js-native-voting` | `@zcashlabs/zcash.js-native-voting-android` | `@zcashlabs/zcash.js-native-voting-ios` |

Install exactly one package per platform: the two-platform package, or the Android and/or iOS package.
Never install two for the same platform; the Expo plugin and the package's JavaScript refuse that. The
single-platform packages leave out the other platform's libraries. Everything below applies to each of them;
use the name of the one you install.

Each row also has a symbols package of the same version, `@zcashlabs/zcash.js-native-symbols` and
`@zcashlabs/zcash.js-native-voting-symbols`, with the libraries' symbol files for crash reporters. An app never
installs it; see
[native crash symbolication](https://zcashlabs.github.io/zcashjs/api/platforms.html#native-crash-symbolication).

This package is experimental.

## Install

Install from the `next` tag. A wallet app on both platforms:

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native@next
```

An app that also votes (with `@zcashlabs/zcash.js-voting`):

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native-voting@next @zcashlabs/zcash.js-voting@next
```

For one platform, install its package instead, for example `@zcashlabs/zcash.js-native-android@next`. After
changing which native package the app has, rebuild the native app.

The packages share one version, and this package pins `@zcashlabs/zcash.js` to its exact version. A bare
`@zcashlabs/zcash.js` resolves an older version without React Native support, which then fails that pin.

## Requirements

- React Native 0.79 or newer, with the New Architecture and Hermes. Older versions cannot register the iOS
  module. The legacy (bridge) architecture is not supported.
- iOS 15.1 or newer; Android API 24 or newer on a 64-bit device (`arm64-v8a` or `x86_64`).
- With Expo: SDK 53 or newer (React Native 0.79) and a development build. SDK 52 ships React Native 0.76.
  Expo Go cannot load native modules.
- Metro with `allowOptionalDependencies` on. The native packages are optional peer dependencies of
  `@zcashlabs/zcash.js`, whose React Native build `require`s all six and skips the missing ones. Expo's Metro
  config has it on; in a bare React Native app whose preset does not, set it in `metro.config.js`:

  ```js
  const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
  module.exports = mergeConfig(getDefaultConfig(__dirname), {
    transformer: { allowOptionalDependencies: true },
  });
  ```

Tested: CI runs the repository's Expo example on an Android API 34 emulator and an iOS simulator with Expo SDK
53 (React Native 0.79) and Expo SDK 58 (React Native 0.88), and a bare React Native 0.79 app (no Expo) on both.
Versions in between and physical devices are not tested.

## Expo

Add the config plugin of the native package you installed to your app config, then make a development build
(`npx expo prebuild` or `eas build`):

```json
{
  "expo": {
    "plugins": ["@zcashlabs/zcash.js-native"]
  }
}
```

The plugin checks that the New Architecture is on for each platform the app builds, that the iOS deployment
target is 15.1 or newer and the Android `minSdkVersion` 24 or newer (when `expo-build-properties` sets them),
and that no other native package covers the same platform. It limits the Android build to the 64-bit ABIs this
package ships. The plugin of an `-android` or `-ios` build checks and changes only that platform. Bare React Native apps set
`reactNativeArchitectures=arm64-v8a,x86_64` in `android/gradle.properties` instead.

## Use

Storage and proving parameters live in app directories, given as absolute paths starting with `/`. Keep them
out of the documents directory, which iOS and Android back up: `noBackupDirectory()` returns a directory the
OS keeps but never backs up (`Library/Application Support/zcash.js`, excluded with
`NSURLIsExcludedFromBackupKey`, on iOS; `zcash.js` in `noBackupFilesDir` on Android). A wallet is then not
restored onto a new device; the app recovers the account from its mnemonic instead, which brings back funds and
mined history but not the operation journal or payments still in progress.

```ts react-native
import { createWalletClient, nativeProving } from '@zcashlabs/zcash.js';
import { noBackupDirectory } from '@zcashlabs/zcash.js-native';

export async function openWallet(endpoint: string, key: Uint8Array) {
  const directory = noBackupDirectory();
  return createWalletClient(endpoint, {
    network: 'testnet',
    storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: key },
    proving: nativeProving({ directory: `${directory}/zcash-params` }),
  });
}
```

The Expo plugin does not change the app's backup settings (`android:allowBackup` and its backup rules). See
[storage and backups](https://zcashlabs.github.io/zcashjs/api/platforms.html#react-native) for the reasons, for
other locations such as Expo's `Paths.cache`, and for `file://` URIs.

Hermes has no `crypto.getRandomValues`: generate a new mnemonic from native entropy, for example
`entropyToMnemonic(Crypto.getRandomBytes(32), wordlist)` with `expo-crypto` and `@scure/bip39`, or install
`react-native-get-random-values` in a bare app. See
[Create a new mnemonic account](https://zcashlabs.github.io/zcashjs/api/accounts-signers.html#create-a-new-mnemonic-account).

The native library speaks gRPC over HTTP/2, so queries and block streams reach a standard lightwalletd (such as
`https://testnet.zec.rocks:443`) with no `fetch`: leave `transportOptions.fetch` unset. Supplying
`transportOptions.fetch` switches the wallet to gRPC-Web, which a standard lightwalletd refuses with
`PROTOCOL_MISMATCH` (`detail: 'NATIVE_GRPC_ENDPOINT'`).

Native TLS uses Mozilla's root certificates compiled into the library, not the device's trust store, and connects
directly: it ignores device trust settings, MDM and user-installed CAs, and system proxies, and its roots change only
with an app release. For a server behind a private CA or a network that needs a proxy, use gRPC-Web with a custom
`fetch` (`transportOptions.fetch`) that goes through the platform's networking. See
[Light-client transports](https://zcashlabs.github.io/zcashjs/api/platforms.html#light-client-transports).

A streaming `fetch` is needed only in two places. React Native's default `fetch` cannot stream, so give one such
as `expo/fetch` to `downloadProvingParameters`, which writes the parameter files chunk by chunk. The SDK's `fetch`
options take `FetchLike`, which `expo/fetch` satisfies:

```ts react-native
import { downloadProvingParameters } from '@zcashlabs/zcash.js';
import { noBackupDirectory } from '@zcashlabs/zcash.js-native';
import { fetch } from 'expo/fetch';

export async function fetchProvingParameters() {
  await downloadProvingParameters({ directory: `${noBackupDirectory()}/zcash-params`, fetch });
}
```

And to reach a gRPC-Web endpoint, pass it as `transportOptions.fetch`: block streams over gRPC-Web need a
streaming `fetch`:

```ts react-native
import { createWalletClient, nativeProving } from '@zcashlabs/zcash.js';
import { noBackupDirectory } from '@zcashlabs/zcash.js-native';
import { fetch } from 'expo/fetch';

export async function openOverGrpcWeb(endpoint: string, key: Uint8Array) {
  const directory = noBackupDirectory();
  return createWalletClient(endpoint, {
    network: 'testnet',
    storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: key },
    proving: nativeProving({ directory: `${directory}/zcash-params` }),
    transportOptions: { fetch },
  });
}
```

See [light-client transports](https://zcashlabs.github.io/zcashjs/api/platforms.html#light-client-transports).

With a wallet build, `createVoting` fails with `RUNTIME_UNAVAILABLE`; voting needs a voting build
(`-native-voting`, `-native-voting-android` or `-native-voting-ios`).

## Documentation

The developer guide's [React Native section](https://zcashlabs.github.io/zcashjs/api/platforms.html#react-native)
covers setup, storage paths and backups, proving parameters and light-client transports, the
[app lifecycle and background sync](https://zcashlabs.github.io/zcashjs/api/platforms.html#app-lifecycle-and-background-sync)
(AppState, iOS background tasks, Android background work, first-sync data use), and
[store submission](https://zcashlabs.github.io/zcashjs/api/platforms.html#store-submission) (export
compliance, Data safety, store policies, app size).
[Upgrading](https://zcashlabs.github.io/zcashjs/api/upgrading.html) covers over-the-air updates, which must not
change this package's version, and the wallet database across versions.
[Coin-holder voting](https://zcashlabs.github.io/zcashjs/api/voting.html#react-native) covers voting. The
[full guide](https://zcashlabs.github.io/zcashjs/) covers the SDK itself.

## License

MIT. The native libraries include third-party code under the licenses in `licenses/`.
