# Build the native SDK components

Build host selection covers **macOS (Apple Silicon and Intel)** and **Linux
x86_64**. On Windows, use **WSL2 with an x86_64 Linux distribution**, and run all
commands with the Linux tools inside WSL (prefer a checkout in its Linux filesystem).
Native Windows and Linux ARM builds are not configured.

Install Node **22+**, Git, curl, a host C compiler and binutils,
and [rustup](https://rustup.rs/). The build selects matching WASI SDK and
wasm-bindgen archives automatically; no manual platform flags are needed.

- **macOS:** install Xcode Command Line Tools with `xcode-select --install`.
  With Homebrew, `brew install node` supplies Node.
  Use native ARM tools on Apple Silicon rather than mixing Rosetta installations.
- **Debian/Ubuntu/WSL:** install `build-essential`, `git`, `curl` and
  `ca-certificates`; install Node 22 or newer.

From a clean, committed checkout:

```sh
cargo xtask build
```

`cargo xtask` is a repository-local Cargo alias, not an installed command. Cargo
builds the small `xtask/` binary using its own committed lockfile. Rustup selects
the minimal toolchain from `rust-toolchain.toml`; the task ensures the WASM target
is installed and downloads the pinned WASI SDK and wasm-bindgen release archives. Archive SHA-256 values are checked
before extraction. Cargo downloads are locked; the owned policy patches and
cached crate sources are checked before compilation. No crates.io publication
of this repository is required.

The first run needs network access and compiles the native wallet and three
codecs. Expect minutes rather than seconds and several GB of free disk space.
This is a developer build, never an npm install hook.

## Outputs and repeat builds

`build/sdk/` contains:

- `bundle/`: wallet WASM, generated JS bindings and handwritten host adapters.
- `primitive/`: stateless network, transaction and viewing codec bindings/WASM.
- `lightwire/` and `transparent-address/`: independently built codec outputs and receipts.
- `build.json`: successful-build receipt, source revision and verified artifact hashes.

The SDK repository consumes these outputs and owns worker bundling, final npm
packaging and proving-parameter acquisition. This repository does not publish npm
packages or ship a JavaScript SDK distribution.

Downloads and Cargo build outputs are cached under `.cache/sdk/`; rustup uses its
normal toolchain directory. The task itself uses Cargo’s normal download cache
and `xtask/target/`. Cargo tracks changes to compilation inputs. To build
again, choose a new output directory while retaining the cache:

```sh
cargo xtask build --output build/sdk-next
```

Use `--cache /absolute/path` to select another dedicated cache, including an empty
one for clean-cache verification. Output directories must be new and separate
from the cache. The build fills a hidden directory beside the output and renames
it into place when complete, so a failed build leaves no output; if the output
appears meanwhile, another build owns it and this one fails naming the path.
`npm run build` serializes builds of one revision; do not otherwise run two
builds against the same checkout/cache concurrently. Both default output and cache
directories are ignored.
Commit source changes before building so the receipt identifies their exact revision.

The build verifies native unit tests, primitive JS tests, codec source/graph checks
and the wallet WASM interface. SDK wallet lifecycle and browser integration tests
remain in the SDK repository. The optional threaded wallet is not part of this
baseline build. Historical qualification scripts remain for their recorded runs;
`cargo xtask build` is the portable entry point for the current SDK components.
Python is not required by this build. The independent protobuf test oracle and
historical qualification scripts still use Python.

Checks for build failure handling, committed codec generation, and one locked
version of every `zakura-*` crate (plus `orchard`, `sapling-crypto`, `halo2_proofs`,
`halo2_gadgets` and `bellman`) across `Cargo.lock`, `lightwire/Cargo.lock` and
`transparent-address/Cargo.lock`:

```sh
cargo test --locked --manifest-path xtask/Cargo.toml
cargo xtask generate --check
cargo xtask deps
```

## Repository layout

| Path | Contents |
| --- | --- |
| `crates/core` | `zcashjs-bindings-core`: all wallet and codec logic, target-neutral. `api.rs` lists the exported surface; `host.rs` is what a front-end supplies (clock, SQLite open/policy, thread-pool readiness). |
| `crates/wasm` | `zcashjs-bindings-wasm`: `#[wasm_bindgen]` wrappers with the generated `bindings.js` names, the SQLite VFS adapter (`wallet-host/adapter.c`) and the WASM thread pool. |
| `crates/native` | `zcashjs-bindings-native`: a C ABI (`include/zakura_native.h`) for iOS, Android and host tests, with owner-thread runtimes (a call completes through a ticket, `zb_call_wait`/`zb_call_poll`, or a completion callback, `zb_call_start_cb`, which the React Native module uses so no thread waits per call), native storage (owner lock, `zakura-enc` encryption VFS), natively verified proving parameters and native HTTP/2 gRPC to lightwalletd (`src/grpc.rs`, feature `grpc`, native targets only). `js/bindings.mjs` presents the `bindings.js` interface over it. |
| `lightwire`, `transparent-address` | Separately locked codec crates for the WASM codec builds. |
| `*.mjs`, `wallet-host/*.mjs` | JS glue shared by both front-ends. |

## Native (React Native) libraries

```sh
cargo xtask build-mobile --targets android --output build/native   # ANDROID_NDK_HOME (NDK r26+)
cargo xtask build-mobile --targets ios --output build/native-ios   # macOS with Xcode
cargo xtask build-mobile --targets host --output build/native-host # host library + test bridge
```

`--targets` takes a comma-separated list of `android`, `ios`, `host` and `wasi` (default
`android,ios`, which needs macOS with Xcode and the NDK). Each `--output` must not exist yet.

Outputs: `android/jniLibs/<abi>/libzcashjs_bindings_native.so` (arm64-v8a, x86_64),
`ios/ZakuraNative.xcframework`, `include/`, `js/` and `native-build.json`, which records
artifact hashes, the source revision, the variant, the dependency-graph digest and
toolchains. The libraries report the same revision and digest at runtime (`identity()`).
`symbols/` keeps the unstripped Android libraries (linked with a GNU build-id) and the
iOS device library with its line tables, for symbolicating native crashes;
`native-build.json` lists them under `symbols`, and the packages never ship them (see
[native crash symbolication](../docs/api/platforms.md#native-crash-symbolication)).

The mobile libraries are built with `cargo rustc --crate-type cdylib` (Android) and
`--crate-type staticlib` (iOS) rather than `cargo build`: the crate also declares `rlib`
for its tests and the bridge binary, and Cargo skips the `mobile` profile's fat LTO for
a library with `rlib` among its crate types, leaving LLVM bitcode in every object of
the static library.

Each iOS library is prelinked (`ld -r -exported_symbols_list`) into one object that
exports only the C ABI (`_zb_*`), then archived: the static library would otherwise export
rusqlite's bundled SQLite, secp256k1 and the rest, which clash with, or bind to, an app's
own SQLite (expo-sqlite, op-sqlite, `-lsqlite3`). The build fails if `nm -g` shows any other
symbol. `cargo xtask prelink-apple --target TRIPLE LIBRARY OUTPUT` runs the same step on
any Apple staticlib, for example an `aarch64-apple-darwin` one on a Mac without the iOS SDK.

Each Android library is linked with a version script that keeps its dynamic symbol table
to the C ABI (`zb_*`): rustc's own version script for a cdylib also exports every
dependency's `#[no_mangle]` function (secp256k1-sys's `rustsecp256k1_v0_14_*`), which only
an exact `local:` name can hide (`ANDROID_HIDDEN` in `xtask/src/mobile.rs`). The build
fails if `llvm-nm -D --defined-only` shows any other symbol.
zcash.js packages the Android and iOS outputs as `@zcashlabs/zcash.js-native` with
`scripts/build-react-native-package.js --require android,ios ANDROID_OUTPUT IOS_OUTPUT`;
see [Build from source](../docs/api/building-locally.md#react-native).

### Voting variant

`--variant voting` (default `wallet`) builds the same library with Valar Group's
`zcash_voting` added (the voting calls), for `@zcashlabs/zcash.js-voting`. It has the same
output layout and library names, and caches apart from the wallet build
(`target/native-voting`).

```sh
cargo xtask build-mobile --targets wasi --variant voting --output build/voting-wasi       # Node and browsers
cargo xtask build-mobile --targets android,ios --variant voting --output build/native-voting # React Native
cargo xtask build-mobile --targets host --variant voting --output build/native-voting-host  # host tests
```

The `wasi` target builds `wasi/engine.wasm` for `wasm32-wasip1-threads`, which
`@zcashlabs/zcash.js-voting/engine` hosts on Node and in browsers. zcash.js ships it in
`@zcashlabs/zcash.js-voting-engine` (a dependency of `@zcashlabs/zcash.js-voting`) with
`scripts/build-voting-package.js build/voting-wasi`. The Android and iOS outputs are
packaged as `@zcashlabs/zcash.js-native-voting` and its `-android` and `-ios` packages with
`scripts/build-react-native-package.js --variant voting --require android,ios ANDROID_OUTPUT IOS_OUTPUT`;
see [Build from source](../docs/api/building-locally.md#voting).

Native checks:

```sh
WALLET_TEST_ROOT=$(mktemp -d) cargo test --locked -p zcashjs-bindings-core --features wallet-storage
cargo test --locked -p zcashjs-bindings-native
cargo xtask build --output build/sdk && cargo xtask build-mobile --targets host --output build/native-host
node tests/native-parity.mjs build/sdk build/native-host/host/zcashjs-native-bridge
cc crates/native/tests/abi.c -Icrates/native/include -Lbuild/native-host/host -lzcashjs_bindings_native -o abi \
  && LD_LIBRARY_PATH=build/native-host/host ./abi
```

The parity suite runs the same inputs through the WASM bindings and the native ABI and
requires identical results and thrown values.

`tests/grpc.rs` runs the gRPC transport against local servers. A read-only check against a
live lightwalletd:

```sh
ZAKURA_GRPC_LIVE=https://testnet.zec.rocks:443 cargo test --locked -p zcashjs-bindings-native --test grpc live -- --ignored
```
