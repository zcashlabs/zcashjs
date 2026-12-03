# Build with zcash.js

A practical TypeScript guide to chain queries, local wallets, receiving, sending, signing, and payment recovery.

Start with [installation and a first request](api/installation.md), then follow the [developer guide](api/README.md). For the complete wallet journey, read the [walkthrough](api/walkthrough.md). The [API reference](api/reference.md) maps the implemented exports to examples.

`@zcashlabs/zcash.js@1.0.0-rc.2` is an experimental release with bundled codec capsules, a baseline wallet engine, workers, and local Sapling proving assets. Wallet execution loads the bundled engine automatically; proving assets load only when needed. Applications supply endpoints and storage. No separate runtime package, Rust installation, or post-install asset download is required.

Companion packages install at the same version from the `next` tag: `@zcashlabs/zcash.js-native` runs the core natively on [React Native](api/platforms.md#react-native), and `@zcashlabs/zcash.js-voting` adds shielded [coin-holder voting](api/voting.md) on Node, browsers and React Native. A React Native app that votes installs `@zcashlabs/zcash.js-native-voting`, the voting build of the native core, instead of `-native`. Each also comes as Android-only and iOS-only packages.

Browser bundlers emit lazy WASM, worker, and proving files alongside the application; deploy those files too. Persistent Node wallets currently require Linux and `flock`. Historical wallet-database migration and the complete live-browser send/receive round trip are not yet qualified. See [wallet setup](api/wallet-runtime.md) and [platform limits](api/platforms.md).

This developer guide is published with VitePress on [GitHub Pages](https://zcashlabs.github.io/zcashjs/). See [Maintain and publish](api/gitbook.md) for documentation checks and deployment.
