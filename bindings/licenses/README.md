# Distribution licenses

The project-owned SDK, bindings, C adapter and codec wrappers are licensed under the root MIT [LICENSE](../LICENSE). Third-party code retains the grants and conditions below; the project license does not relicense it.

Keep this directory and the root LICENSE with redistributed JavaScript/WASM artifacts. The runtime manifest describes executable assets; these notices are accompanying distribution files, not executable assets to load into a worker.

- `NATIVE.txt` and `native-sources.json`: 409 third-party package versions covering the Zakura Common 5.4 wallet graph, the NU7 graph, the native gRPC transport of the React Native library (#217) and the retained baseline inventory, including conservative host/build/target-only coverage. This also covers every registry package/version in the standalone lightwire and transparent-address locks. It does not claim every listed crate is linked.
- `PLATFORM.txt`: WASI SDK 27.0, wasi-libc, LLVM/compiler-rt and SQLite notices, preserving their MIT, Apache, BSD and LLVM-exception conditions. SQLite's copyright dedication is separate from its Rust wrapper license.
- `RUST-STABLE.html` and `RUST-NIGHTLY.html`: the installed toolchains' complete standard-library copyright documents, including their third-party attributions.
- `CODECS.txt`: the pinned vendored protocol and generated binding/bundler helper notices. Upstream server-product references in COPYING do not add those server dependencies to this SDK.

For dual or multiple grants, the native manifest explicitly records the selected permissive option. The two Zakura packages without their own packaged license files select their declared Apache-2.0 option and reproduce that license from the same fork revision; authors and source identities are retained. The `r-efi` MIT grant and copyright are in its original AUTHORS file. The conjunctive Unicode-3.0 obligation is retained. `ring` declares `Apache-2.0 AND ISC`: both grants apply and are retained. `webpki-roots` (Mozilla's root certificates) is under CDLA-Permissive-2.0, retained with its text. No LGPL option is selected.

The NU7 update retains missing Apache license texts from each package's recorded source revision. Four packages declare CC0 but omit its text: their packaged READMEs are retained alongside the full CC0 grant from `hex-conservative` 1.3.0. The manifest identifies that source separately from each package's archive checksum.

No proving-parameter blobs or server executables are distributed here. Public proving loads assets supplied through the caller's `loadAsset` callback. Network-definition bytes are distinct from proving material. If a distributor separately bundles proving assets, documentation-site dependencies or other applications, their additional distribution terms must be included with those assets.

The Zakura Common 5.4 additions were produced by `update.py` (run it after a dependency change with the new build receipt; it appends one titled section, keeps every earlier entry and verifies every notice hash). Packages without packaged notices reproduce the selected license file from their recorded source revision. The three `zakura-bento` crates record a revision that `zakura-core/common` never published, so their entries use the same repository's `LICENSE-MIT` at the revision their sibling crates were published from, and say so.

This inventory applies to the retained baseline wallet package and current threaded package03, plus the embedded SDK codecs. It is an engineering license/notice reconciliation, not a change to the dependencies or an authorization to publish. Future dependency or artifact changes require corresponding notice updates.
