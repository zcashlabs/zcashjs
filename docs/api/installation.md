# Installation and first request

## Install from npm

Use Node **22.23.4+, 24.22.1+ or 26.12.1+**: the first versions on each line with the fix for the Brotli decoder flaw CVE-2026-111497, which is reachable through `fetch()` and `node:zlib`. The package's `engines` field is `>=22.3.0`, what the code itself needs, so that React Native apps built under any Node are not refused. The React Native native packages declare the same `engines`. On Node below the security floor the SDK runs but emits a `ZCASHJS_NODE_SECURITY` process warning; upgrade Node when you see it. CI tests all three lines. The repository pins 22.23.4 in `.nvmrc` for development.

```sh
npm install @zcashlabs/zcash.js@next
```

Prereleases are on the `next` npm tag. A bare `npm install @zcashlabs/zcash.js`
resolves the `latest` tag, an older release without React Native or voting support.

The package includes TypeScript declarations, the wallet engine and workers. You do
not need a separate runtime package or Rust toolchain. The Sapling proving parameters
(about 51 MB) are not in the package: a wallet downloads them the first time it makes a
Sapling proof, checked against pinned SHA-256s. For offline or air-gapped machines,
install them as a package too:

```sh
npm install @zcashlabs/zcash.js-sapling-params@next
```

and pass `proving: packagedProving(saplingParams)`. See
[proving parameters](platforms.md#proving-parameters) for where they are downloaded from
and cached.

Use TypeScript with ESM imports. For a Node project, set `"type": "module"` in
`package.json` and use `"module": "NodeNext"` in `tsconfig.json`. Browser
applications can use their existing TypeScript/ESM bundler.

## Make your first request

In `index.ts`:

```ts
import { createLightClient } from '@zcashlabs/zcash.js';

async function main() {
  const light = await createLightClient('https://testnet.zec.rocks:443', {
    network: 'testnet',
  });

  const tip = await light.getTip();
  console.log(tip.height, tip.hash);
}

main().catch(console.error);
```

The example awaits inside a function rather than at the top level of the module:
React Native's Metro and Hermes do not support top-level `await`, so the same code
works on every platform.

Run this through your TypeScript project's usual build/run command. The endpoint
above serves native gRPC for Node; browser requirements are below.

The SDK supplies the testnet genesis hash, activation schedule, and transport
defaults. No wallet is created and no funds are needed for this request.
`getTip()` returns the block height, display-order block hash, source label, and
observation time.

Omitting `network` selects **mainnet**; use a matching mainnet endpoint. A network
mismatch fails rather than silently changing chains. See
[network configuration](networks-amounts.md) for custom definitions and
[light clients](light-client.md) for transport overrides.

## Browser applications

Import the same package through your TypeScript/ESM bundler. Queries do not start
the wallet runtime or open a database. Browser lightwallet endpoints must provide
**gRPC-Web** and permit your application's origin through **CORS**; a native
gRPC endpoint alone is not sufficient.

For wallets, bundlers emit the lazy runtime and worker assets alongside your
application. Deploy those assets too. Browsers cannot read the Sapling parameters
from their default host: serve them with the app or use
`@zcashlabs/zcash.js-sapling-params` (see [proving parameters](platforms.md#proving-parameters)). See [platforms](platforms.md) for
storage requirements and current limitations.

## React Native applications

Install the SDK and a native package, then import the SDK as usual:

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-native@next
cd ios && pod install   # bare React Native; Expo: add the plugin and run a development build
```

Both packages must be the same version: the native package pins the SDK's exact version as
a peer dependency, so installing one from `next` and the other without a tag conflicts.
`@zcashlabs/zcash.js-native` covers both platforms; single-platform packages and voting
builds are listed in [platforms](platforms.md#react-native). Install one per platform.

The native packages are optional peer dependencies of `@zcashlabs/zcash.js`: install the
one you use directly, as above. The SDK's React Native build `require`s all six and skips
the missing ones, so Metro must allow optional dependencies. Expo's Metro config does. In
a bare React Native app whose preset does not, set it in `metro.config.js`:

```js
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
module.exports = mergeConfig(getDefaultConfig(__dirname), {
  transformer: { allowOptionalDependencies: true },
});
```

CI tests Expo SDK 53 (React Native 0.79) and Expo SDK 58 (React Native 0.88) on an
Android emulator and an iOS simulator; see [tested versions](platforms.md#react-native).

The React Native build runs the Zakura core as a native library instead of
WebAssembly, so it needs the New Architecture: React Native 0.79+, or Expo SDK 53+.
Storage and proving paths are absolute file paths, not `file://` URIs. Wallet storage is `native-filesystem`,
and proving parameters live in an app directory, downloaded there with `downloadProvingParameters`.
The SDK package still contains the WebAssembly build for Node and browsers (about 26 MB
unpacked), which React Native never loads; npm cannot leave it out per platform. The native library connects to
standard lightwalletd endpoints such as `https://testnet.zec.rocks:443` directly. See
[platforms](platforms.md#react-native).

Change the SDK only in a native build: an over-the-air update that changes it breaks
wallet opening on installed apps. See [upgrading](upgrading.md).

## Next steps

- [Open a wallet](wallet-runtime.md) to create accounts and scan for funds.
- [Light client](light-client.md) for queries and streams.
- [Public client](public-client.md) if you use a JSON-RPC server.
- [Coin-holder voting](voting.md) with `@zcashlabs/zcash.js-voting`.
- [Build from source](building-locally.md) only if you want to develop or package the SDK yourself.
