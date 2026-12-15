# Upgrading

An app that moves to a new version of the SDK changes two things on every device: the
code, and the wallet database, which the new code migrates on its first open. On React
Native the code is in two parts, the JavaScript bundle and the native library, and they
must change together. This page covers what each change does and how to recover when
one goes wrong.

## Over-the-air updates

`@zcashlabs/zcash.js` and the native package (`@zcashlabs/zcash.js-native`,
`-native-voting`, or their `-android` and `-ios` packages) are one unit. The JavaScript
build of the SDK is made for one revision of the native library, and the native runtime
checks it when it starts: a wallet opened from JavaScript of another revision fails
with `PROTOCOL_MISMATCH` and `detail: 'NATIVE_REVISION_MISMATCH'`, before it touches
storage. Every SDK version can be a new revision.

An over-the-air update (expo-updates, EAS Update, CodePush) replaces only the JavaScript
bundle. If it changes the SDK version, every installed app that takes it can no longer
open a wallet until a store update brings the matching native library. So:

- An over-the-air update must never change the version of `@zcashlabs/zcash.js` or of the
  native package. Change them only in a new native build that goes through the stores.
- Tie the update channel to the SDK version, so that the update service never offers a
  bundle to a binary with a different one.

### expo-updates

expo-updates gives an update only to builds with the same `runtimeVersion`. Put the
native package's version into it. The native package pins the SDK's exact version as a
peer dependency, so its version also names the SDK version. Add an `app.config.js` next
to `app.json`, which Expo passes in as `config` (or merge this into the one you have):

```js
// app.config.js
const { version: zcashjs } = require('@zcashlabs/zcash.js-native/package.json');

module.exports = ({ config }) => ({
  ...config,
  // Any SDK change gives a new runtime version, so old binaries never receive the bundle.
  runtimeVersion: `${config.version}-zcashjs-${zcashjs}`,
});
```

Name the package your app installs (`@zcashlabs/zcash.js-native-voting/package.json`, for
example). With app version `1.4.0` and SDK `2.0.1`, the runtime version is
`1.4.0-zcashjs-2.0.1`. A build made after an SDK upgrade gets a new runtime version,
and bundles made for it never reach older binaries.

Expo's fingerprint policy works too, without a config file:

```json
{
  "expo": {
    "runtimeVersion": { "policy": "fingerprint" }
  }
}
```

The fingerprint is a hash of the app's native inputs, which include the native package's
files, so a new native package changes it. It does not cover `@zcashlabs/zcash.js`
itself, which has no native code: rely on the peer pin, and do not install with
`--legacy-peer-deps` or `--force`, which let the two versions drift apart. The
`appVersion` policy is safe only if you raise the app version with every SDK upgrade.

### CodePush and other update services

CodePush and similar services choose updates by the binary's app version
(`CFBundleShortVersionString` on iOS, `versionName` on Android). Raise the app version
in every build that changes the SDK, and target each JavaScript update only at binary
versions built with the same SDK version.

### Detect a mismatch at runtime

A mismatch shows when the app opens a wallet, or on its first other call into the native
library, such as `defineNetwork`. Catch it and ask the user to update the
app from the store, rather than reporting a broken wallet:

```ts react-native
import { createWalletClient, isZcashError, nativeProving } from '@zcashlabs/zcash.js';
import type { WalletClient } from '@zcashlabs/zcash.js';

export type Opened =
  | { readonly kind: 'open'; readonly wallet: WalletClient }
  | { readonly kind: 'update-app' } // this JavaScript needs a newer native build
  | { readonly kind: 'newer-database' }; // a newer SDK version wrote this wallet

// `params` is the directory given to downloadProvingParameters.
export async function openWallet(
  endpoint: string, path: string, key: Uint8Array, params: string,
): Promise<Opened> {
  try {
    const wallet = await createWalletClient(endpoint, {
      network: 'mainnet',
      storage: { kind: 'native-filesystem', path, encryptionKey: key },
      proving: nativeProving({ directory: params }),
    });
    return { kind: 'open', wallet };
  } catch (error) {
    if (isZcashError(error) && error.code === 'PROTOCOL_MISMATCH'
      && error.detail === 'NATIVE_REVISION_MISMATCH') return { kind: 'update-app' };
    if (isZcashError(error) && error.code === 'MIGRATION_REQUIRED') return { kind: 'newer-database' };
    throw error;
  }
}
```

A revision mismatch leaves the wallet files as they were. Then stop the update from
reaching more devices: with EAS Update, roll the channel back to the previous update or
to the build's embedded bundle (`eas update:roll-back-to-embedded`). Devices that
already took the update load the rolled-back bundle on a later launch.

## Wallet database across SDK versions

Each open checks the database's whole schema before it changes anything, then brings
it up to date:

- **Forward.** A database written by an earlier SDK version is migrated to the current
  schema in place, on the first open. There is no step to run and no copy is kept.
  Migrations only go forward: no SDK version turns a database back into an older
  schema.
- **Newer database, older SDK.** The SDK accepts only the migrations and tables it knows,
  each with its exact definition. A database that a newer SDK version has migrated
  (migrations this version does not know, or tables it does not expect) fails to open
  with `MIGRATION_REQUIRED`. The check only reads, so the file is left byte for byte as
  it was, and the newer SDK version still opens it. A newer SDK version that did not
  change the schema leaves a database the older one still opens.
- **Failed migration.** A forward migration that fails also reports
  `MIGRATION_REQUIRED`. Migrations commit one at a time, so the file can be left partly
  migrated, at a schema this SDK version still accepts: opening it again retries the
  remaining migrations. If they fail every time, keep the directory, report the
  failure, and rebuild in a new directory as in step 3 of
  [MIGRATION_REQUIRED after a rollback](#migration-required-after-a-rollback).
- **Operation storage (#459).** The first open by this version rebuilds the tables
  that hold proposals and finalized transactions, so the same records can also hold
  Bonsai and Ironwood payments. Every existing operation, its bytes and its retry
  history are kept exactly. The rebuild itself is one transaction: if it is
  interrupted, the operation tables keep their previous form and the next open runs it
  again (other steps of that open may already have committed). It cannot be undone, so
  an earlier SDK version then fails to open the wallet with `MIGRATION_REQUIRED`.
- **Mainnet NU8 schedule (2.0.1).** The schema does not change, but the first open of a
  mainnet wallet by 2.0.1 rebinds it from the earlier built-in preset to the one that
  schedules NU8 at 3685000 (see
  [preset rebinds](networks-amounts.md#define-the-network-once)). After that,
  2.0.0 fails to open it with `NETWORK_MISMATCH`, not `MIGRATION_REQUIRED`; the recovery
  below applies the same way. A pending payment can refuse the rebind; the wallet then
  stays on its earlier preset until that payment is mined or abandoned. Devices need 2.0.1
  before mainnet reaches height 3685000: from then on, an app on 2.0.0 cannot complete a
  handshake with a light server on NU8 or build a valid transaction.
- **Damage.** A truncated or overwritten file fails with `STORAGE_ERROR` instead (see
  [errors](errors-lifecycle.md)).

The same rules hold on Node, in browsers and on React Native, which share the storage
code. Migrating a wallet created by an earlier version is not yet qualified (see
[current limits](platforms.md#current-limits)): test the upgrade on a copy of a real
wallet before you ship it.

## MIGRATION_REQUIRED after a rollback

App stores do not downgrade an installed app: pausing a staged rollout or a phased
release stops new installs of the newer build, but devices that already have it keep
it. Their wallets have been migrated. An app build that goes back to an older SDK
version, for example a store build with a higher version number made from older code,
then fails to open those wallets with `MIGRATION_REQUIRED`. So does an older build
installed by hand over a newer one.

When that happens:

1. **Do not delete the wallet directory.** It is intact, and it holds what a seed cannot
   bring back: account names, imported viewing keys, the addresses already handed out,
   and the state of payments in flight.
2. **Roll forward if you can.** Ship a build with the same or a newer SDK version than
   the one that migrated the database, with the fix you rolled back for. It opens the
   wallet as it is.
3. **If the older build must stay,** move the directory aside (rename it, or keep it
   where it is and give the wallet a new path) so that a later build can still open it.
   Then rebuild the wallet in a new directory from the user's mnemonic, with each
   account's birthday (see [accounts](accounts-signers.md#recover-from-a-known-scan-height)),
   and sync. Funds and on-chain history come back from the chain; the local data listed
   above does not.

On React Native the SDK has no backup API, and `noBackupDirectory()` keeps the wallet out
of device backups, so there is no earlier copy to restore. On Linux, a
[closed-wallet backup](operations.md#closed-wallet-backup-on-linux) taken before the
upgrade can be reopened by the old SDK version.
