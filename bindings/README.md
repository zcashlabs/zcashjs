# zcashjs-bindings

The Rust core of zcash.js: one shared crate with a WebAssembly front-end (Node and
browsers) and a native front-end (iOS and Android for React Native).

| Crate | Role |
| --- | --- |
| `crates/core` (`zcashjs-bindings-core`) | Wallet and codec logic, target-neutral |
| `crates/wasm` (`zcashjs-bindings-wasm`) | `#[wasm_bindgen]` front-end |
| `crates/native` (`zcashjs-bindings-native`) | C ABI for React Native and host tests |
| `lightwire`, `transparent-address` | Separately locked codec crates |

`npm run build` at the repository root builds this workspace; there is no separate
release. To build or test it directly:

```sh
cargo xtask build                          # WASM wallet and codecs
cargo xtask build-mobile --targets host    # native host library and test bridge
cargo xtask deps                           # one version of every Zakura crate
```

- [BUILDING.md](BUILDING.md): toolchain, outputs, native libraries and native checks.
- [Build from source](../docs/api/building-locally.md): the SDK build and how it uses this workspace.
- [QUALIFICATION.md](QUALIFICATION.md): the historical qualification record from `jp4g/zakura-bindings`.
