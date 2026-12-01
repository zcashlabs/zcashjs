# Valar Group components: inventory

Decisions for each Valar Group component that zcash.js uses or might use (#84). All
crates listed are `MIT OR Apache-2.0` on crates.io, which is compatible with this
repository's licensing.

| Component | Decision | Where | Status |
|---|---|---|---|
| `zcash_voting` (round driver, delegation, vote, share reveal) | Crate in `bindings/` | `bindings/crates/voting`, used whole through its own driver | In use. The engine uses the `feat/optional-builtin-network` branch (#91) because the published 5.4.1 always compiles its own network clients, which do not build for WASI. Move to a published release once one has that option. |
| `voting-circuits` (Delegation K=12, Vote K=11) | Crate dependency | Through `zcash_voting`; verifying-key fingerprints pinned in `crates/voting/tests/vk_fingerprints.rs` (`=0.15.0`) | In use |
| `pir-client` / `pir-types` (nullifier non-membership, ZIP 1198) | Crate dependency | Through `zcash_voting`; every request goes through the host's `fetch` (`route.rs`) | In use |
| `vote-commitment-tree` / `-client` (vote-tree sync) | Crate dependency | Through `zcash_voting`, host transport | In use |
| `token-holder-voting-config` (signed static and dynamic round configs) | External service, verified locally | `config.rs` authenticates the documents (draft ZIP 1244); `packages/voting` fetches them | In use; the static config is pinned by checksum |
| Vote chain (`svoted`, Cosmos SDK) | External service | Submission and round metadata over the host transport (`round.rs`) | In use; round creation is #95 |
| Wallet PIR (`zakura-pir-client`, Enhance/Transparent/Status/Receiver) | Crate in `bindings/core` behind a feature | Planned in #88 | Not started |
| Governance PCZT flows | Out of scope for now | — | Revisit if an app needs governance-specific signing beyond delegation |
| Custody-delegated voting (`custody-voter`) | Out of scope for now | — | It serves custodians voting for clients; zcash.js wallets vote for themselves |

## Zakura pins

The voting build resolves onto the same `zakura-*` versions as the wallet (one Zakura
version, checked by `cargo xtask deps`), with no second copy of any Zakura crate.

## Proof cost

Measured so far: a delegation proof in WebAssembly on Node takes 38.5–43.8 s (one note
padded to five slots, K=12; live testnet run, `docs/audits/README.md`). Vote-proof,
browser and mobile measurements are still to be recorded.
