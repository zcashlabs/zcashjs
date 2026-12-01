# Audit brief: performance and code quality

Scope, build instructions, baselines and known leads for the performance and code-quality audits of zcash.js. It covers the SDK, the bindings workspace, the React Native module and `@zcashlabs/zcash.js-voting`. State as of `main` after #94.

## Scope

| Area | Path | Lines | What it is |
| --- | --- | ---: | --- |
| SDK | `src/` | 16.1k | TypeScript: wallet client, runtime selection, workers, storage hosts, light clients |
| Core | `bindings/crates/core/src` | 7.6k* | Rust wallet engine over `zakura-wallet-lib`: accounts, sync, proposals, PCZT, signer |
| Native front-end | `bindings/crates/native/src` | 2.8k | C ABI, owner-thread runtimes, encryption VFS, native storage, voting calls |
| Voting core | `bindings/crates/voting/src` | 1.0k | `zcash_voting` wiring: config, routes, sessions, signer, round driver |
| WASM front-end | `bindings/crates/wasm/src` | 0.5k | wasm-bindgen exports for the browser/Node wallet |
| Build | `bindings/xtask/src`, `scripts/` | 2.7k | Reproducible builds, receipts, dependency policy, packaging |
| Voting package | `packages/voting` | 1.1k | JS API, Node and browser WASI hosts for the voting engine |
| React Native | `packages/react-native` | 0.2k | JSI bridge (C++) over the native library |

Rust line counts are after `rustfmt`.

\* About 6.2k more lines of `wallet/schema_catalog.rs` are generated from the source DDL and kept unformatted.

Out of scope: upstream crates used whole (`zakura-*`, `zcash_voting`, `pir-client`, `voting-circuits`). Their behaviour matters only where we call them.

## Build and test

```sh
npm ci && npm run build          # SDK + WASM wallet (cargo xtask build) + React Native bundle
npm test                          # SDK suites
npm run test:react-native         # React Native build on the native host library
npm run test:voting               # voting end to end: React Native, Node (WASI engine), headless Firefox
cd bindings
cargo xtask generate --check && cargo xtask deps
WALLET_TEST_ROOT=$(mktemp -d) cargo test -p zcashjs-bindings-core --features wallet-storage
cargo test -p zcashjs-bindings-native --features voting
cargo test -p zcashjs-bindings-voting
cargo fmt --all -- --check && cargo clippy --workspace --all-targets --features zcashjs-bindings-native/voting -- -D warnings
```

CI runs all of the above (`.github/workflows/{bindings,sdk,react-native,voting}.yml`).

## Performance baselines

Measured on a Linux x86_64 developer machine (8 cores, 30 GB RAM), Node 26, 2026-11-30.

| Measure | Value | Notes |
| --- | ---: | --- |
| Wallet WASM (`bindings_bg.wasm`) | 18.9 MB | Shipped with the SDK for browsers and Node |
| Native library, wallet build (host `.so`) | 18.0 MB | Profile `mobile` (fat LTO) |
| Native library, voting build (host `.so`) | 32.4 MB | Adds `zcash_voting`, circuits, PIR client, tokio |
| Voting engine `engine.wasm` | 31.1 MB (9.4 MB gzip) | `wasm32-wasip1-threads`, release profile, no size optimization |
| React Native JS bundle | 496 KB | `dist/react-native/index.js` |
| Delegation proof, WASM on Node | 38.5–43.8 s | 1 note padded to 5 slots, K=12 Halo2; live testnet run |
| Delegation proof, native | 1.30–1.73 s (median 1.49 s) | K=12, `voting-circuits` 0.15.0's own `delegation` bench, i7-4770K, 8 threads; key generation 1.15 s once; proving key 156 MB in memory; proof 11,328 bytes |
| Vote proof, native | 1.59 s (key generation, prove and verify) | K=11, `voting-circuits`' `typed_verify_accepts_proof_created_by_typed_builder`; peak RSS 170 MB |
| Vote proof, WASM | not measured | Needs a live round in its voting phase; `voting-circuits` does not build single-threaded for WASI |
| PIR inputs for delegation | 0.07 s | Local PIR server; network time excluded |
| Voting engine startup in a browser | not measured | Module compile plus worker start-up |

### Hot paths

- **Wallet sync and scan:** `core/src/wallet/` scan and enhancement, called from `src/wallet/sync*`. Batch size is `runtime.scanBatchSize`.
- **Proving:** Sapling and Ironwood spend proofs for payments, and the delegation and vote proofs for voting. In WASM, rayon threads come from `wasm32-wasip1-threads` workers.
- **Engine call transport:** `packages/voting/engine/abi.js` polls ticket completion every 2 ms with `setTimeout`.
- **Browser file I/O:** every WASI file call is a `postMessage` round trip to the single OPFS worker, served one at a time (`browser-fs.js`). SQLite issues many small reads and writes.
- **Encryption VFS** (`native/src/vfs.rs`): AES-GCM per 4 KiB block. The journal is append-only frames re-read on open.

## Security-sensitive surfaces (for reviewers)

- **Key material:**
  - The signer and token lifecycle (`core/src/wallet/signer.rs`).
  - `OrchardSpendAuth` for voting delegation.
  - Zeroization of keys passed through JS (`encryptionKey`, mnemonic bytes).
- **At-rest encryption:** `native/src/vfs.rs` and `src/runtime/encrypted-storage.ts` (byte-compatible).
  - Covers kinds 1–4: the wallet and voting databases and their journals.
  - A registered directory refuses WAL and SHM files.
  - Admission runs before SQLite opens a file.
- **Storage ownership:** `owner.lock`.
  - Native: `flock`.
  - WASI: the host grants one open per inode. Node shares a lock table across threads; the browser keeps OPFS handles open.
- **WASI hosts as sandboxes:**
  - Node `packages/voting/engine/wasi.js`: root-relative resolution, refusal of symlinks that lead outside, fixed-size shared fd and lock tables.
  - Browser `browser-fs.js`: OPFS only.
- **Native C ABI:** `native/src/wire.rs` decoding limits, plus ticket and runtime caps in `native/src/runtime.rs`.
- **Voting trust chain:**
  - The static config is pinned by SHA-256.
  - Round entries are signed (`RoundAuthPayloadV2`), and the server's `ea_pk` must equal the signed one.
  - Host requests go through JS `fetch` with no redirects, timeouts and response-size ceilings (`voting/src/route.rs`, `packages/voting/index.js`).

## Known leads

These are code-quality and performance issues we already know about. Auditors should confirm or rank them, not rediscover them.

1. **Formatting and lint:** core Rust was written as long single-line functions.
   - `rustfmt` now covers the workspace and both codec crates, and CI enforces it along with `clippy -D warnings`.
   - `.git-blame-ignore-revs` lists the formatting commit, so `git blame` skips it.
   - Several `#[allow]`s are deliberate, each with a comment: an 8-argument wire entry point and a unit-error host hook.
2. **Panics in non-test Rust:** core has 172 `unwrap()` and 5 `expect`; native has 40 and 13; WASM has 6. Many are on infallible conversions; each needs classifying.
3. **`unsafe`:** 85 occurrences in native (C ABI, SQLite VFS FFI) and 6 in WASM.
4. **String-keyed call dispatch:** `native/src/dispatch.rs` and `native/src/voting.rs` match on call names with literal argument counts. The JS side (`bindings/crates/native/js`, `packages/voting/index.js`) mirrors them by hand, with no generated contract between the two.
5. **Two WASI hosts:** the Node (`wasi.js`) and browser (`browser-wasi.js`, `browser-fs.js`) hosts implement preview1 twice. Both only handle clock subscriptions in `poll_oneoff`, and neither implements `fd_readdir`.
6. **Polling, not notification:** engine tickets are polled every 2 ms (`abi.js`); voting host requests are polled every 10 ms (`packages/voting/index.js`).
7. **Browser file I/O is serialized:** one queue serves every thread's file calls (`browser-fs.js`), so mkdir stays atomic for SQLite's dot-file locks. This is the likely bottleneck for browser sync and proving.
8. **Build flag:** the voting engine is built with `RUSTC_BOOTSTRAP=1` (scoped to that build, see `xtask/src/mobile.rs`). Stable rustc compiles `wasm32-wasip1-threads` with atomics but hides `cfg(target_feature = "atomics")`, which `maybe-rayon` needs.
9. **Engine startup:** the engine exports its own WASI reactor `_initialize` (`native/src/lib.rs`), because rustc links no `crt1-reactor` into this cdylib.
10. **Dependency forks:** `zcash_voting` and `zakura-wallet-lib` come from our forks until valargroup/zcash_voting#415 and zakura-core/wallet-libraries#410 are released.
11. **Size:** no `wasm-opt`, `opt-level = "z"`, or feature trimming has been tried on `engine.wasm` or the voting native library.
12. **Tests:** the end-to-end voting tests drive the round only to `needs_bundle_setup`. The full delegation-and-vote path has been run live once (2026-11-30: 1 TAZ Ironwood note, local staging stack), but no test automates it (see #95).
