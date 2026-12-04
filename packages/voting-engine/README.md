# @zcashlabs/zcash.js-voting-engine

The voting engine of [`@zcashlabs/zcash.js-voting`](https://github.com/zcashlabs/zcashjs) for Node and
browsers: the voting build of the zcash.js native engine, compiled to WebAssembly for `wasm32-wasip1-threads`
(`engine.wasm`, about 34 MB). `createEngine` from `@zcashlabs/zcash.js-voting/engine` loads it.

**Platforms:** Node and browsers. React Native apps vote on `@zcashlabs/zcash.js-native-voting`, the voting
build of the native core: React Native resolves `@zcashlabs/zcash.js-voting` to modules that never import this
package, so an app bundle carries no `engine.wasm`.

## Install

Do not install it yourself: `@zcashlabs/zcash.js-voting` depends on it at its own exact version.

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-voting@next
```

## Use

Nothing to import: `createEngine({ root })` (Node) or `createEngine({ directory })` (browsers) loads its
`engine.wasm`. If this package does not load, the install is broken, and `createEngine` without a `wasm` option
rejects with `ASSET_UNAVAILABLE`. In browsers the bundler (webpack 5, Vite) emits `engine.wasm` as an asset.

To pass the module yourself, `wasm` (a `file:` URL on Node, the asset's URL in a bundle) is exported:

```ts
import { createEngine } from '@zcashlabs/zcash.js-voting/engine';
import { wasm } from '@zcashlabs/zcash.js-voting-engine';

export const start = (root: string) => createEngine({ wasm, root });
```

The file is also exported as `@zcashlabs/zcash.js-voting-engine/engine.wasm`, and `build.json` (the
`bindings/` revision it was built from, its length and SHA-256) as `@zcashlabs/zcash.js-voting-engine/build.json`.
See the developer guide's [voting chapter](https://zcashlabs.github.io/zcashjs/api/voting.html).

## License

The package code is MIT (`LICENSE`). `engine.wasm` contains third-party code (Rust crates, the Rust standard
library, SQLite, wasi-libc and the LLVM runtime) under the licenses in `licenses/`; the `license` field is the
SPDX expression of all of them.
