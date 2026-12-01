# Build from source

Applications can install the [prebuilt npm package](installation.md) without Rust
or post-install downloads.

## Prerequisites

- macOS (Apple Silicon/Intel) or Linux x86_64. On Windows, use WSL2 x86_64 and
  keep the checkout in its Linux filesystem.
- Node 22.23.4 (pinned in `.nvmrc`), npm, Git, curl and [rustup](https://rustup.rs/).
- C compiler and binutils: `xcode-select --install` on macOS; `build-essential`
  and `ca-certificates` on Debian/Ubuntu/WSL.

The native build installs its pinned Rust/WASM toolchain, WASI SDK and wasm-bindgen.

## Build and test

```sh
git clone https://github.com/zcashlabs/zcashjs.git
cd zcashjs
npm ci
npm run build
```

The first build downloads inputs, takes several minutes and needs several GB of
disk space. Later builds verify and reuse native/proving caches. SDK output is
regenerated in ignored `dist/`; tracked files stay unchanged.

Run `npm run check` for lint, build and Node tests. See
[tests/README.md](https://github.com/zcashlabs/zcashjs/blob/main/tests/README.md)
for browser and optional integration tests.

## Source inputs

This repository holds both the TypeScript SDK and its Rust core. The Rust workspace in
[`bindings/`](https://github.com/zcashlabs/zcashjs/tree/main/bindings) has three crates:
- `zcashjs-bindings-core`: the shared logic;
- `zcashjs-bindings-wasm`: the WebAssembly front-end;
- `zcashjs-bindings-native`: the native front-end, a C ABI for React Native.

It also holds the native codecs. `npm run build` runs `cargo xtask build` there (Rust from
`bindings/rust-toolchain.toml` via rustup), so one commit builds and tests Rust and
JavaScript together.

The native build is identified by the git tree of `bindings/`. Commits that change only
JavaScript reuse the cached native build. Uncommitted changes under `bindings/` are
refused: commit them first, so the build receipt names its exact source. The toolchain,
lockfiles and tool hashes pin the build inputs.

## Work on the Rust workspace

`bindings/` is a Cargo workspace. Rustup installs the toolchain pinned in
`bindings/rust-toolchain.toml` on first use; `cargo xtask` is a repository-local alias,
so run these from `bindings/`:

```sh
cd bindings
cargo test --locked --manifest-path xtask/Cargo.toml   # build tooling
cargo xtask generate --check                           # committed codec generation
cargo xtask deps                                       # one version of every Zakura crate
cargo deny check                                       # licenses, advisories, sources (deny.toml)
WALLET_TEST_ROOT=$(mktemp -d) cargo test --locked -p zcashjs-bindings-core --features wallet-storage
cargo test --locked -p zcashjs-bindings-native
```

The native/WebAssembly parity suite, the C ABI test and the native library outputs are
described in [`bindings/BUILDING.md`](https://github.com/zcashlabs/zcashjs/blob/main/bindings/BUILDING.md).
Android builds need `ANDROID_NDK_HOME` (NDK r26+); iOS builds need macOS with Xcode.

A change to `bindings/` and the JavaScript that depends on it land in the same pull
request: the SDK build always uses the committed `bindings/` tree of its own commit.

Releases up to v1.0.0-rc.2 were built from the separate `jp4g/zakura-wasm-bindings` repository
(later `jp4g/zakura-bindings`), which was imported into `bindings/` with its history.

Sapling parameters come from `https://download.z.cash/downloads/`, checked against
the sizes and hashes in [proving-assets.ts](https://github.com/zcashlabs/zcashjs/blob/main/src/wallet/proving-assets.ts).
Generated production assets stay out of Git; pinned test fixtures remain tracked.

## Cache recovery

Run one build at a time per checkout. Remove the relevant cache and retry:

| Problem | Remove |
| --- | --- |
| Rebuild native output | `.cache/native/<bindings tree>/sdk/` |
| Rebuild the native host library (React Native tests) | `.cache/native/<bindings tree>/mobile-host/` |
| Rust build cache | `.cache/native/cache/` |
| Checksum mismatch | The cached file named in the error |
| Reset all SDK build caches | `.cache/native/`, `.cache/proving/`, `dist/` |

Failed builds remove `dist/`. Rustup and Cargo also retain their own toolchain caches.

## Local package

```sh
mkdir -p /tmp/zcash-package
npm pack --pack-destination /tmp/zcash-package
```

`npm pack` builds and includes the JavaScript, declarations, WASM, workers, proving
assets and licenses. Install the resulting tarball from your application:

```sh
npm install /tmp/zcash-package/zcashlabs-zcash.js-1.0.0-rc.2.tgz
```

Use the filename printed by `npm pack` for the current version.

## React Native

`npm run build` also writes `dist/react-native/`, the WebAssembly-free bundle Metro
loads. The native libraries are built from `bindings/`:

```sh
cd bindings
cargo xtask build-mobile --targets android --output /tmp/native   # needs ANDROID_NDK_HOME
cargo xtask build-mobile --targets ios --output /tmp/native-ios   # macOS with Xcode
cd -
node scripts/build-react-native-package.js /tmp/native            # fills packages/react-native
```

`npm run test:react-native` builds the host library (`--targets host`). It runs
`dist/react-native` in a Node process that lacks WebAssembly, workers and WebCrypto,
against the actual native library, and checks that encrypted wallets move between
Node and the native library. Device runs use the
[example app](https://github.com/zcashlabs/zcashjs/tree/main/examples/react-native).

## Documentation

```sh
npm run docs:typecheck
npm run docs:build
npm run docs:dev
```

Preview at `http://127.0.0.1:4173/`. The guide is published at [zcashlabs.github.io/zcashjs](https://zcashlabs.github.io/zcashjs/). See [Maintain and publish](gitbook.md) for GitHub Pages deployment and production preview instructions.
