# React Native example

An Expo development build that runs `@zcashlabs/zcash.js` on React Native with the
native Zakura core (no WebAssembly): viewing keys and addresses, a memory wallet, and
an encrypted durable wallet that is reopened, using synthetic regtest data.

This example builds against this repository: its dependencies are `file:../..` and
`file:../../packages/react-native`, and the native package is built locally. Run it from
a clone; it cannot be copied into another project as is. An app outside the repository
installs `@zcashlabs/zcash.js@next` and `@zcashlabs/zcash.js-native@next` from npm
instead (see [Platforms](../../docs/api/platforms.md#react-native)). The example commits
no lockfile, so `npm run setup` resolves the newest versions its ranges allow; the
`package-lock.json` it writes is ignored by Git.

## Prerequisites

- The [source-build prerequisites](../../docs/api/building-locally.md#prerequisites):
  Node 22.23.4, npm, Git, curl, a C compiler and [rustup](https://rustup.rs/) (the native
  build runs `rustup target add` for the mobile targets).
- Android: the Android SDK, a JDK, and NDK r26+ with `ANDROID_NDK_HOME` set.
- iOS: macOS with Xcode.
- Expo SDK 53 (React Native 0.79), as pinned in `package.json`. The SDK needs React
  Native 0.79+ (Expo SDK 53+) and the New Architecture.

## Run

```sh
# From the repository root: build the SDK and the native package.
npm ci && npm run build
cd bindings
cargo xtask build-mobile --targets android --output /tmp/native-android   # needs ANDROID_NDK_HOME
cargo xtask build-mobile --targets ios --output /tmp/native-ios           # macOS with Xcode
cd ..
node scripts/build-react-native-package.js --require android,ios /tmp/native-android /tmp/native-ios

cd examples/react-native
npm run setup       # installs dependencies and generates ios/ and android/ (expo prebuild)
npm run android     # or: npm run ios (macOS)
```

To run one platform, build only its output and pass just that one to
`build-react-native-package.js`, with `--require` naming only that platform (for example
`--require android /tmp/native-android`). Each `--output`
directory must not exist yet: choose a new one, or remove the old one, before rebuilding.

The app keeps its wallets and proving parameters under `noBackupDirectory()` from
`@zcashlabs/zcash.js-native`, a directory the OS leaves out of iCloud, device and Android
backups, rather than in the backed-up documents directory (see
[Platforms](../../docs/api/platforms.md#react-native)).

The screen ends with "All checks passed". CI runs the same flow on an Android emulator
and an iOS simulator with Maestro (`e2e/offline.yaml`). CI installs the packages the way
an app does: it packs the SDK and the two-platform native package with `npm pack` (the
native package's prepack check included), points the example at the `.tgz` files with
`scripts/example-from-packs.js`, and runs it on the pinned Expo SDK 53 and on Expo SDK
58 (React Native 0.88), moved to with `--expo 58` and `npx expo install --fix`. It also runs
the example with the other native packages installed from their `.tgz` files under their
own names (`example-from-packs.js --native`): `@zcashlabs/zcash.js-native-android` on
Android and `@zcashlabs/zcash.js-native-ios` on iOS, and the voting build below on both.
The app finds `noBackupDirectory()` in whichever native package it has (`native.js`); an
app imports it from the one package it installs. A bare React Native app (community CLI,
no Expo) made from the same tarballs and checks is built for release and run too
(`example-from-packs.js --bare`). Expo Go cannot load the native module; use a development
build.

## Voting variant

The example runs with the wallet build of the native core (`@zcashlabs/zcash.js-native`).
With the voting build instead, it also shows a voting screen from
`@zcashlabs/zcash.js-voting`: the rounds Valar's staging config signs, the ones still open
on the vote chain, an account's eligibility at a round's snapshot, and a vote for a funded
testnet account. Build the voting packages and set the example up with them:

```sh
# From the repository root, after npm run build.
cd bindings
cargo xtask build-mobile --targets android --variant voting --output /tmp/native-voting-android
cargo xtask build-mobile --targets ios --variant voting --output /tmp/native-voting-ios     # macOS with Xcode
cd ..
node scripts/build-react-native-package.js --variant voting --require android,ios /tmp/native-voting-android /tmp/native-voting-ios

cd examples/react-native
npm run setup:voting   # instead of npm run setup
npm run android        # or: npm run ios
```

`setup:voting` installs `packages/react-native-voting` under its own name,
`@zcashlabs/zcash.js-native-voting`, plus `@zcashlabs/zcash.js-voting` and
`expo-secure-store`, and removes `@zcashlabs/zcash.js-native` from `node_modules` (an app has
one native package), all without changing `package.json`. The app picks up whichever is
installed: `app.config.js` swaps in the voting package's config plugin, and `native.js`
loads `noBackupDirectory()` from it. Run `npm run setup` to go back to the wallet build. The config and
lightwalletd endpoint are in `app.json` (`expo.extra.voting`). The screen needs the
network; the voting hotkey is derived from the account and round (`deriveHotkey`) and a
copy is cached with `expo-secure-store`, so a vote resumes after a restart, and after an
uninstall from the same mnemonic. The mnemonic you type is used for the eligibility check and
the signer only, and is not stored: it is turned into bytes, which are cleared once the
signer token stands in for it. Going to the background stops a vote or share pass at its
next checkpoint (Vote resumes it); once voted, the screen runs the delayed share passes
(`trackShares`) while the app is in the foreground. A real app also runs them from a
background task (see [Delayed share work](../../docs/api/voting.md#delayed-share-work)).

CI installs the packed `@zcashlabs/zcash.js-native-voting` and `@zcashlabs/zcash.js-voting`
under their own names (`example-from-packs.js --native voting`), builds the example for
release on Android and iOS, and checks with Maestro (`e2e/voting.yaml`) that the voting
screen appears after the offline checks. The rounds it lists need the network and are not
checked there.
