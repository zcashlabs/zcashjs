# @zcashlabs/zcash.js-native

The native Zakura core for [`@zcashlabs/zcash.js`](https://github.com/zcashlabs/zcashjs) on React Native
(iOS and Android). It holds the prebuilt Rust core (an iOS XCFramework and Android libraries for `arm64-v8a`
and `x86_64`) and a C++ TurboModule. Your app imports only `@zcashlabs/zcash.js`; on React Native it runs on
this package instead of WebAssembly, with the same results, errors and storage format.

This is an experimental prerelease.

## Install

Install both packages from the `next` tag:

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native@next
```

The two packages share one version, and this package pins `@zcashlabs/zcash.js` to its exact version. A
bare `@zcashlabs/zcash.js` resolves an older version without React Native support, which then fails that
pin.

## Requirements

- React Native 0.77 or newer (the peer dependency), with the New Architecture and Hermes. The legacy
  (bridge) architecture is not supported.
- iOS 15.1 or newer; Android API 24 or newer on a 64-bit device (`arm64-v8a` or `x86_64`).
- With Expo: SDK 53 or newer (React Native 0.79) and a development build. SDK 52 ships React Native 0.76
  and fails the peer dependency. Expo Go cannot load native modules.

## Expo

Add the config plugin to your app config, then make a development build (`npx expo prebuild` or
`eas build`):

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
`FileSystem.documentDirectory` is a `file://` URI: strip the scheme first.

```js
import { createWalletClient, nativeProving } from '@zcashlabs/zcash.js';

const wallet = await createWalletClient(endpoint, {
  network: 'testnet',
  storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: key },
  proving: nativeProving({ directory: `${directory}/zcash-params` }),
});
```

React Native's default `fetch` cannot stream: light-client block streams need a streaming `fetch` such as
`expo/fetch`, passed as `transportOptions.fetch`.

Coin-holder voting (`@zcashlabs/zcash.js-voting`) needs the voting build of this package; see
[Coin-holder voting](https://zcashlabs.github.io/zcashjs/api/voting.html#react-native).

## Documentation

The developer guide's [React Native section](https://zcashlabs.github.io/zcashjs/api/platforms.html#react-native)
covers setup, storage paths, proving parameters and streaming `fetch`. The
[full guide](https://zcashlabs.github.io/zcashjs/) covers the SDK itself.

## License

MIT. The native libraries include third-party code under the licenses in `licenses/`.
