# zcash.js native core for React Native

The native Zakura core for [`@zcashlabs/zcash.js`](https://github.com/zcashlabs/zcashjs) on React Native
(iOS and Android). It holds the prebuilt Rust core (an iOS XCFramework and Android libraries for `arm64-v8a`
and `x86_64`) and a C++ TurboModule. Your app imports only `@zcashlabs/zcash.js`; on React Native it runs on
this package instead of WebAssembly, with the same results, errors and storage format.

It comes in two builds from the same source:

| Package | Use it for |
| --- | --- |
| `@zcashlabs/zcash.js-native` | Wallets |
| `@zcashlabs/zcash.js-native-voting` | Wallets plus coin-holder voting with [`@zcashlabs/zcash.js-voting`](https://zcashlabs.github.io/zcashjs/api/voting.html) |

Install one of them, never both. Everything below applies to either; use the name of the one you install.

This package is experimental.

## Install

Install from the `next` tag. A wallet app:

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native@next
```

An app that also votes:

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native-voting@next @zcashlabs/zcash.js-voting@next
```

The packages share one version, and this package pins `@zcashlabs/zcash.js` to its exact version. A bare
`@zcashlabs/zcash.js` resolves an older version without React Native support, which then fails that pin.

## Requirements

- React Native 0.79 or newer, with the New Architecture and Hermes. Older versions cannot register the iOS
  module. The legacy (bridge) architecture is not supported.
- iOS 15.1 or newer; Android API 24 or newer on a 64-bit device (`arm64-v8a` or `x86_64`).
- With Expo: SDK 53 or newer (React Native 0.79) and a development build. SDK 52 ships React Native 0.76.
  Expo Go cannot load native modules.

## Expo

Add the config plugin to your app config (`@zcashlabs/zcash.js-native-voting` for the voting build), then
make a development build (`npx expo prebuild` or `eas build`):

```json
{
  "expo": {
    "plugins": ["@zcashlabs/zcash.js-native"]
  }
}
```

The plugin checks that the New Architecture is on and that the iOS deployment target is 15.1 or newer, and
limits the Android build to the 64-bit ABIs this package ships. Bare React Native apps set
`reactNativeArchitectures=arm64-v8a,x86_64` in `android/gradle.properties` instead.

## Use

Storage and proving parameters live in app directories, given as absolute paths starting with `/`. Expo's
document directory (`Paths.document.uri` in current `expo-file-system`) is a `file://` URI: strip the scheme
first.

```js
import { createWalletClient, nativeProving } from '@zcashlabs/zcash.js';

const wallet = await createWalletClient(endpoint, {
  network: 'testnet',
  storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: key },
  proving: nativeProving({ directory: `${directory}/zcash-params` }),
});
```

Hermes has no `crypto.getRandomValues`: generate a new mnemonic from native entropy, for example
`entropyToMnemonic(Crypto.getRandomBytes(32), wordlist)` with `expo-crypto` and `@scure/bip39`, or install
`react-native-get-random-values` in a bare app. See
[Create a new mnemonic account](https://zcashlabs.github.io/zcashjs/api/accounts-signers.html#create-a-new-mnemonic-account).

React Native's default `fetch` cannot stream: light-client block streams need a streaming `fetch` such as
`expo/fetch`, passed as `transportOptions.fetch`.

With `@zcashlabs/zcash.js-native`, `createVoting` fails with `RUNTIME_UNAVAILABLE`; voting needs
`@zcashlabs/zcash.js-native-voting`.

## Documentation

The developer guide's [React Native section](https://zcashlabs.github.io/zcashjs/api/platforms.html#react-native)
covers setup, storage paths, proving parameters and streaming `fetch`, and
[Coin-holder voting](https://zcashlabs.github.io/zcashjs/api/voting.html#react-native) covers voting. The
[full guide](https://zcashlabs.github.io/zcashjs/) covers the SDK itself.

## License

MIT. The native libraries include third-party code under the licenses in `licenses/`.
