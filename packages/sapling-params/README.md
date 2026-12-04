# @zcashlabs/zcash.js-sapling-params

The Sapling proving parameters (`sapling-spend.params` and `sapling-output.params`, about 51 MB)
for [`@zcashlabs/zcash.js`](https://github.com/zcashlabs/zcashjs), with their SHA-256s, for
wallets that must prove without network access: offline machines, air-gapped signers, CI.

Without this package the SDK downloads the two files on first use from
`https://download.z.cash/downloads/` and checks them against its pinned SHA-256s. With it, a
wallet reads the files installed here instead and never downloads them.

**Platforms:** Node and browsers. React Native apps use `nativeProving` with files in an app
directory (see [Platforms](https://zcashlabs.github.io/zcashjs/api/platforms.html#react-native)).

## Install

The package and the SDK share one version, install from the `next` tag, and the package pins
the SDK's exact version:

```sh
npm install @zcashlabs/zcash.js@next @zcashlabs/zcash.js-sapling-params@next
```

## Use

Pass the package's `saplingParams` to the SDK's `packagedProving` as the wallet's `proving`.
The SDK uses the package only when it is given this way; it never looks for it by itself.

```ts
import { createWalletClient, packagedProving } from '@zcashlabs/zcash.js';
import { saplingParams } from '@zcashlabs/zcash.js-sapling-params';

export function openWallet(path: string) {
  return createWalletClient('https://testnet.zec.rocks:443', {
    network: 'testnet',
    storage: { kind: 'node-filesystem', path },
    proving: packagedProving(saplingParams),
  });
}
```

- On Node, the files are read from this package's directory in `node_modules`.
- In browsers, the bundler (webpack 5, Vite, Rollup/Rolldown) emits both files as assets from
  `new URL('./sapling-spend.params', import.meta.url)`; deploy them with the app. They load only
  when a proof needs them.

## Verification

- `packagedProving` refuses a package whose hashes are not the SDK's pins (`ASSET_INTEGRITY`):
  install the version that matches the SDK.
- Every load is checked again: exact length and SHA-256 before the bytes reach the prover. A
  changed or truncated file fails the proof with `ASSET_INTEGRITY`; a missing one with
  `ASSET_UNAVAILABLE`.
- `SHA256SUMS` lists the same hashes for checking the files by hand, e.g. after copying them
  to an air-gapped machine:

  ```sh
  cd node_modules/@zcashlabs/zcash.js-sapling-params && sha256sum -c SHA256SUMS
  ```

`npm pack` in this directory copies the files from the repository's verified `.cache/proving`
(fetched from `https://download.z.cash/downloads/` once, and checked against the SDK's SHA-256
and BLAKE2b-512 pins) and refuses to pack files or hashes that do not match those pins.

## License

The package code is MIT (`LICENSE`). The parameter files' provenance and redistribution notices
(MIT or Apache-2.0) are in `licenses/SAPLING-PARAMETERS.md`, with both license texts.
