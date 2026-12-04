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

Run `npm run check` for lint, build and Node tests. The React Native and voting checks
(`test:react-native`, `test:hermes`, `test:voting`) are separate; see
[React Native](#react-native) and [Voting](#voting). See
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

Versions before 1.0.0-rc.1 were built from the separate `jp4g/zakura-wasm-bindings` repository
(later `jp4g/zakura-bindings`), which was imported into `bindings/` with its history.

The build keeps a copy of the Sapling parameters in `.cache/proving/` for the tests and
`@zcashlabs/zcash.js-sapling-params`. They come from `https://download.z.cash/downloads/`,
checked against the sizes and hashes (SHA-256 and BLAKE2b-512) in
[proving-assets.ts](https://github.com/zcashlabs/zcashjs/blob/main/src/wallet/proving-assets.ts).
The SDK package does not include them.
Generated production assets stay out of Git; pinned test fixtures remain tracked.

## Cache recovery

Run one build at a time per checkout. Remove the relevant cache and retry:

| Problem | Remove |
| --- | --- |
| Rebuild native output | `.cache/native/<bindings tree>/sdk/` |
| Rebuild the native host library (React Native tests) | `.cache/native/<bindings tree>/mobile-host/` |
| Rebuild the host voting library (React Native voting tests) | `.cache/native/<bindings tree>/mobile-host-voting/` |
| Rebuild the WASI voting engine (`engine.wasm`) | `.cache/native/<bindings tree>/mobile-host-voting-wasi/` |
| Rust build cache | `.cache/native/cache/` |
| Checksum mismatch | The cached file named in the error |
| Reset all SDK build caches | `.cache/native/`, `.cache/proving/`, `dist/` |

Failed builds remove `dist/`. Concurrent builds of one checkout wait for each other,
naming the lock file; a lock left by an exited process is taken over. Rustup and Cargo
also retain their own toolchain caches.

## Local package

```sh
mkdir -p /tmp/zcash-package
npm pack --pack-destination /tmp/zcash-package
```

`npm pack` builds and includes the JavaScript, declarations, WASM, workers and
licenses (about 9.4 MB packed, 32 MB unpacked), but not the Sapling parameters. Install
the resulting tarball from your application:

```sh
npm install /tmp/zcash-package/zcashlabs-zcash.js-1.0.0-rc.2.tgz
```

Use the filename printed by `npm pack` for the current version.

`@zcashlabs/zcash.js-sapling-params` carries the Sapling parameters for offline use. `npm
pack` in `packages/sapling-params` runs `scripts/build-sapling-params-package.js` first,
which copies the two files from `.cache/proving/` (downloading and checking them if
missing) with their license notices, and stops if the files, `index.js` or `SHA256SUMS` do
not match the pins in `proving-assets.ts`:

```sh
cd packages/sapling-params
npm pack --pack-destination /tmp/zcash-package
```

## React Native

`npm run build` also writes `dist/react-native/`, the WebAssembly-free bundle Metro
loads. The native libraries for `@zcashlabs/zcash.js-native` are built from `bindings/`.
Android builds need `ANDROID_NDK_HOME` (NDK r26+), the Android SDK and a JDK; iOS builds
need macOS with Xcode. Each `--output` directory must not exist yet.

```sh
cd bindings
cargo xtask build-mobile --targets android --output /tmp/native-android   # ANDROID_NDK_HOME
cargo xtask build-mobile --targets ios --output /tmp/native-ios           # macOS with Xcode
cd -
npm run build
node scripts/build-react-native-package.js --require android,ios /tmp/native-android /tmp/native-ios
```

The packaging script takes one or more outputs (for example the Android and iOS builds,
made on different machines) and merges their build receipts. Every output must be a
build of the same committed `bindings/` revision as `dist/react-native`, in the script's
variant (wallet unless `--variant voting`). On macOS with the NDK,
`--targets android,ios` builds both platforms into one output.

One run writes, for its variant, the two-platform package, one package per platform
among the outputs, and the symbols package:

| Variant | Two platforms | Android | iOS | Symbol files |
| --- | --- | --- | --- | --- |
| wallet | `packages/react-native` | `packages/react-native-android` | `packages/react-native-ios` | `packages/react-native-symbols` |
| voting | `packages/react-native-voting` | `packages/react-native-voting-android` | `packages/react-native-voting-ios` | `packages/react-native-voting-symbols` |

Only `packages/react-native` has committed sources. The other directories commit only
their `package.json`; the script copies everything else their `files` name from
`packages/react-native`. A package for one platform leaves out the other platform's
glue (the podspec and Objective-C++, or the Gradle, CMake and Java files) and its
section of `codegenConfig`, so that platform's codegen never generates the module twice
when an app has both `-android` and `-ios`.

The script strips the libraries it packs with `llvm-strip` (`LLVM_STRIP`, `llvm-strip`
on `PATH`, the NDK's, or Rust's from `rustup component add llvm-tools`). iOS archives
get `--strip-debug` only: Xcode's `strip` leaves Rust static archives that fail to link. `--no-strip` packs them as built, for a local app only. `npm pack` in each
package runs `check-react-native-package.js` (with `--variant voting` for the voting
packages) first, and refuses unstripped libraries, a two-platform package without both
platforms, libraries from another build, or an iOS archive that exports any symbol other
than the C ABI's `zb_*` (such as its bundled SQLite, which would clash with an app's own)
or that holds LLVM bitcode (left when the library was built without LTO), and an Android
library whose dynamic symbol table defines anything other than `zb_*` or whose LOAD
segments are not aligned for 16 KB pages.

The check also refuses a package for iOS whose `ios/PrivacyInfo.xcprivacy` is missing,
does not parse, declares tracking or collected data, gives a reason Apple does not list
for a category, or declares other categories than the library uses (see
[Platforms](platforms.md#react-native)), or whose podspec does not ship it. The check
finds the categories in the iOS device library itself: its undefined symbols (what
`nm -u` lists, such as `_stat` or `_statfs`) and Objective-C selectors, matched against
Apple's list of required-reason APIs, plus any of those APIs the package's Objective-C++
and C++ glue names.
Outside this repository, where `../../scripts` is missing (a copy of a package
directory, or a Git-URL install), `prepack` skips the check and says so instead of
failing, unless the directory holds a `native-build.json`: native libraries are never
packed unchecked, so it fails instead.

The usage is
`build-react-native-package.js [--variant voting] [--require android,ios] [--no-strip] [--out DIR] OUTPUT...`.
With `--out DIR` it writes the packages, the symbols package included, to
`DIR/react-native[-voting][-android|-ios|-symbols]` instead of `packages/`, copies `packages/react-native`'s committed files there too, and
changes nothing in the checkout, so a read-only checkout can be packaged. It checks each
package it writes against the checkout. Each package there also gets a
`.zcashjs-checkout` file, which is never packed, naming the checkout, so `npm pack` in it
runs that checkout's check wherever `DIR` is. If the checkout has moved, or the file is
gone, `prepack` fails; assemble the packages again.

Each package's `README.md` is `packages/react-native`'s, with the lines that name the
package (its name, build and platforms, and the plugin and import examples) written for
that package.

Each `build-mobile` output also keeps symbol files for
[native crash symbolication](platforms.md#native-crash-symbolication) in `symbols/`,
which no native package holds:

- `symbols/android/<abi>/libzcashjs_bindings_native.so`: each Android library as linked,
  with its symbol table and line tables. It has the GNU build-id of the stripped library
  in `jniLibs` and in the packages.
- `symbols/ios/aarch64-apple-ios/libzcashjs_bindings_native.a`: the device library as
  Cargo built it, before the prelink, with its line tables.

`native-build.json` lists each symbol file's SHA-256 (and, on Android, its build-id)
under `symbols`. The packaging script checks them and copies the list into each
package's receipt, and the prepack guard checks that each packed Android library has the
build-id of its symbol file.

The packaging script copies the symbol files, as built, into the variant's symbols
package (`@zcashlabs/zcash.js-native-symbols`, or `-native-voting-symbols`), with the
same notices, a README and a `native-build.json` that lists them under `symbols` and the
stripped libraries under `libraries`. Like the platform packages, it commits only its
`package.json`. Its prepack guard (`check-react-native-package.js --symbols`, with
`--variant voting` for the voting build) refuses a symbols package without both
platforms, a symbol file that is missing, extra or has another SHA-256 than its
receipt, an Android symbol file without the build-id its receipt names, or symbols that
are not those of the variant's native packages of the same revision: each of them must
list the same symbol files and libraries for every platform it ships, and each of its
Android libraries must have the build-id of its symbol file in the symbols package. A
symbols package that `--out` wrote is checked against the native packages beside it.

Every native build (Android, iOS, the WASI engine and the SDK's WebAssembly) names the
checkout, the crate sources in Cargo's home, rustup's home, the NDK and the build cache
as `/source`, `/cargo`, `/rustup`, `/ndk` and `/cache` in panic messages, `file!()`
strings and debug information, the toolchain's library sources by the
`/rustc/<commit>` name its prebuilt standard library already uses, and any other path
under the builder's home directory as `~`. Two builds of one revision from different
paths are then byte-identical, build-ids included, and neither the libraries nor the
symbol files name a directory of the machine that built them. The build fails if a
file it ships still contains `/home/`, `/Users/`, `.cargo/`, `.rustup/` or one of those
directories, and so do the React Native packages' prepack guard and the voting engine
package's build and prepack check. The scheduled reproducible-build workflow checks both variants on
Android, iOS and WASI. The one exception is the debug map in the iOS XCFramework's
archives, which names their objects on the machine that built them (see below) and which
packing strips: the workflow compares those archives as packed, and the build checks
them that way.

On iOS the prelink keeps the line tables out of the prelinked object: it records a
debug map that names the objects in the Cargo build cache (`--cache`) instead. An app
links the packed archive, which `--strip-debug` leaves without that map, so the app's
dSYM gets Rust function names but no file and line numbers. For file and line numbers in
an app you build yourself, pack the iOS output with `--no-strip` and archive the app on
the Mac that built it, while its build cache is still there: Xcode's `dsymutil` follows
the debug map into the cache and copies the line tables into the app's dSYM.

`npm run test:react-native` builds the host library (`--targets host`). It runs
`dist/react-native` in a Node process that lacks WebAssembly, workers and WebCrypto,
against the actual native library, and checks that encrypted wallets move between
Node and the native library. Device runs use the
[example app](https://github.com/zcashlabs/zcashjs/tree/main/examples/react-native).

`npm run test:hermes` runs `dist/react-native` on the Hermes engine React Native pins,
through the real JSI module. It needs `npm run build`, the Rust toolchain (it builds the
native host library with `cargo xtask build-mobile --targets host`), cmake, make, g++,
git, ICU (`libicu-dev` on Debian/Ubuntu) and network access: the first run clones and
builds Hermes and installs React Native's Babel preset under `build/hermes-check/`.

## Voting

`@zcashlabs/zcash.js-voting-engine` ships `engine.wasm`, the voting build of the native
engine for `wasm32-wasip1-threads`, which `createEngine` from `@zcashlabs/zcash.js-voting/engine`
loads by default. `@zcashlabs/zcash.js-voting` depends on it at the same version; React
Native resolves the voting package to entries that never import it. Build and add it with:

```sh
npm run build
node scripts/build-voting-package.js          # builds the engine (or reuses .cache/native)
node scripts/build-voting-package.js OUTPUT   # or uses an existing build-mobile output
cd packages/voting-engine && npm pack
```

The engine comes from `cargo xtask build-mobile --targets wasi --variant voting` on the
committed `bindings/`. The script checks the build's receipt (the voting variant, the
committed `bindings/` revision and the engine's SHA-256) and that every crate of its
dependency graph has license notices, then writes `engine.wasm`, `build.json` (revision
and SHA-256) and the license notices into `packages/voting-engine`. `npm pack` there runs
`build-voting-package.js --check`, which checks those files without building anything, and
stops if the check fails. `@zcashlabs/zcash.js-voting` itself has no build step.

`@zcashlabs/zcash.js-native-voting`, the React Native voting build, is generated from
the same source as `@zcashlabs/zcash.js-native`. Build its libraries with
`--variant voting`, then assemble `packages/react-native-voting`:

```sh
cd bindings
cargo xtask build-mobile --targets android --variant voting --output /tmp/native-voting-android
cargo xtask build-mobile --targets ios --variant voting --output /tmp/native-voting-ios   # macOS
cd -
npm run build
node scripts/build-react-native-package.js --variant voting --require android,ios \
  /tmp/native-voting-android /tmp/native-voting-ios
cd packages/react-native-voting && npm pack
```

With `--variant voting`, every output must be a voting build, and the run writes
`packages/react-native-voting` and its `-android` and `-ios` packages (see
[React Native](#react-native)). Their `npm pack` runs
`check-react-native-package.js --variant voting` first.

`npm run test:voting` runs voting against the voting builds: the React Native build on
the host library, Node, and headless Firefox. It needs `npm run build`, the Rust
toolchain (it builds the host and WASI voting engines on first use), Firefox and a
compatible geckodriver on `PATH` (or set `GECKODRIVER`).

## Documentation

```sh
npm run docs:typecheck
npm run docs:build
npm run docs:validate   # validates the docs:build output
npm run docs:dev
```

Run `docs:validate` after `docs:build`: it checks whatever is in `docs/.vitepress/dist`,
so a stale build gives stale results.

Preview at `http://127.0.0.1:4173/`. The guide is published at [zcashlabs.github.io/zcashjs](https://zcashlabs.github.io/zcashjs/). See [Maintain and publish](gitbook.md) for GitHub Pages deployment and production preview instructions.
