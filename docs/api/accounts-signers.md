# Accounts and signers

A stored account tracks wallet history. A signer holds authorization capability. Importing viewing data does not grant spending authority, and opening a database does not reattach a signer.

## Recover an existing mnemonic account

```ts
import { accountIndex } from '@zcashlabs/zcash.js';
import type { WalletClient } from '@zcashlabs/zcash.js';

export async function importAccount(wallet: WalletClient, mnemonic: Uint8Array, index: number) {
  return wallet.accounts.import({
    mnemonic,
    accountIndex: accountIndex(index),
    birthday: 'fullScan',
    name: 'Recovered account',
  });
}
```

Pass UTF-8 mnemonic bytes from your application's BIP39 input flow. The returned `{ account, signer }` contains a database account ID and a memory signer. The signer starts **unattached**. Attach it with `wallet.accounts.attachSigner({ accountId: account.id, signer })`; require `binding.state === 'ready'` before relying on it.

`fullScan` is explicit and can be expensive. A known `Birthday` checkpoint limits recovery work. `resolveBirthday` can resolve a height against a light client; the checkpoint must match the account's network and history.

A recovered account shows legacy Orchard funds, but this SDK cannot spend them: it has no legacy Orchard proving and no migration. After a scan they are in the balance's `amounts.total` and in `amounts.unsupportedLegacy`, never in what a send can use. Most shielded mainnet funds from before Ironwood are Orchard, so expect this for many restored mnemonics: show the spendable figure as the amount to send from, warn when `unsupportedLegacy` is not `null`, and tell the user to spend or move those funds with the wallet they came from. See [spendable balance and legacy funds](queries.md#spendable-balance-and-legacy-funds).

For a new account, either sync the wallet first or pass a birthday. Without a birthday, `wallet.accounts.create({ mnemonic })` takes the account's birthday from the wallet's last completed sync, so before the first sync (or when the sync did not reach its target) it fails with `SYNC_REQUIRED`: sync and check `targetReached` first. With a birthday, `wallet.accounts.create({ mnemonic, birthday })` works on a wallet that has never synced, the same way `accounts.import` does; resolve the birthday from a recent height with `resolveBirthday` (see [recover from a known scan height](#recover-from-a-known-scan-height)). `create` takes a checkpoint only, never `'fullScan'`: a new phrase has no history. Either way, `create` picks the next unused account index for the mnemonic. The SDK does not generate or back up the mnemonic for you. Use `create` only for a phrase you have just generated: its first account can issue [Bonsai addresses](receive-addresses.md#bonsai-post-quantum-transparent-addresses) at once, while an imported phrase needs post-quantum discovery first.

## Create a new mnemonic account

Install the same BIP39 implementation used by the runnable testnet example:

```sh
npm install @scure/bip39@2.4.0
```

Use its [mnemonic generator](https://github.com/paulmillr/scure-bip39#usage),
which uses a cryptographically secure random source. Do not supply your own
entropy or use `Math.random()`. Run this once for a new account, not on reopening:

```js
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

export async function createNewAccount(wallet, confirmBackup) {
  const synced = await wallet.sync();
  if (!synced.targetReached) throw Error('Sync stopped before reaching its target');
  const phrase = generateMnemonic(wordlist, 256); // 24 English words
  // Your private UI displays the phrase and confirms the user backed it up.
  if (!await confirmBackup(phrase)) throw Error('Mnemonic backup was not confirmed');
  const mnemonic = new TextEncoder().encode(phrase);
  try {
    return await wallet.accounts.create({ mnemonic });
  } finally {
    mnemonic.fill(0);
  }
}
```

On React Native, Hermes has no `crypto.getRandomValues`, so `generateMnemonic` throws
`crypto.getRandomValues must be defined`. Draw the 32 bytes of entropy from a native
random source instead. With Expo, use `expo-crypto`:

```js
import * as Crypto from 'expo-crypto';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const phrase = entropyToMnemonic(Crypto.getRandomBytes(32), wordlist); // 24 English words
```

In a bare React Native app, install `react-native-get-random-values` and import it once,
first, in the app's entry file (`import 'react-native-get-random-values';`). It installs
`crypto.getRandomValues`, and `generateMnemonic` then works as above.

Hermes provides `TextEncoder` at run time, but `@react-native/typescript-config` leaves
it out of the global types, so `new TextEncoder()` fails `tsc` in a bare React Native
project. Declare it in a global declaration file, for example `text-encoder.d.ts`:

```ts
declare class TextEncoder { encode(input?: string): Uint8Array }
```

To create the account without syncing first, pass a birthday instead (see below):
`resolveBirthday({ light, firstScanHeight: (await light.getTip()).height })` makes a
checkpoint at the current tip, and `wallet.accounts.create({ mnemonic, birthday })` then
needs no sync. The wallet's first sync scans from that height.

`confirmBackup` is an application callback returning a boolean after the user's
backup decision. Never log the phrase or put it in analytics. The SDK takes UTF-8
phrase bytes, not the output of `mnemonicToSeed`. Clearing the byte array does not
erase the immutable JavaScript string or copies held by the UI; release those
references when finished. Persisting a wallet database does not back up its
mnemonic.

The returned `{ account, signer }` has the same ownership as the import example:
attach the signer explicitly, and dispose both the binding and signer when done.
Continue with [receive addresses](receive-addresses.md); creating an account does
not fund it. Use [recovery](#recover-an-existing-mnemonic-account) for an existing
phrase instead of generating a replacement.

## Restore signing after reopening

Use the existing account ID from `accounts.list()` or `accounts.get()`. There is no birthday lookup, network request, reimport or temporary wallet.

```ts
import type { AccountRecord, WalletClient } from '@zcashlabs/zcash.js';

export async function restoreSigning(wallet: WalletClient, accountId: AccountRecord['id'], mnemonic: Uint8Array) {
  const signer = await wallet.accounts.restoreSigner({ accountId, mnemonic });
  try {
    const binding = await wallet.accounts.attachSigner({ accountId, signer });
    return { signer, binding }; // caller disposes both when finished
  } catch (error) {
    await signer.dispose();
    throw error;
  }
}
```

Supply the original `passphrase` bytes too if the account used a BIP39 passphrase. Restoration uses the stored derivation index and verifies the resulting viewing key before returning a caller-owned, unattached signer. A different mnemonic or passphrase rejects with `ACCOUNT_KEY_MISMATCH`. Wallet history, addresses and scan progress stay unchanged. Accounts imported only from viewing keys have no stored derivation index and reject with `SIGNER_CAPABILITY_MISMATCH`; use their external signer with `attachSigner` instead.

On React Native, keep the mnemonic in secure storage behind biometrics and restore the signer when the user first signs after each launch; the [React Native wallet](react-native-wallet.md#restore-the-signer-on-each-launch) shows the whole module.

The bundled baseline runtime supports restoration. Previously reviewed external baseline and threaded runtime artifacts reject with `METHOD_NOT_SUPPORTED`; use the bundled baseline runtime for this operation.

## Recover from a known scan height

Choose a height at or before the account's earliest relevant activity. The helper fetches and validates the preceding tree state; it does not discover when the account was first used.

```ts
import { accountIndex, resolveBirthday } from '@zcashlabs/zcash.js';
import type { LightClient, WalletClient } from '@zcashlabs/zcash.js';

export async function importAtHeight(
  wallet: WalletClient, light: LightClient, mnemonic: Uint8Array, index: number, firstScanHeight: number,
) {
  const birthday = await resolveBirthday({ light, firstScanHeight });
  return wallet.accounts.import({ mnemonic, accountIndex: accountIndex(index), birthday });
}
```

## Import viewing authority

```ts
import type { WalletClient } from '@zcashlabs/zcash.js';

export async function importWatchOnly(wallet: WalletClient, viewingKey: string) {
  return wallet.accounts.import({
    viewingKey, birthday: 'fullScan', viewOnly: true, name: 'Watch only',
  });
}
```

Wallet viewing import uses a full viewing key. Incoming-only viewing is available through standalone [viewing and addresses](receive-addresses.md), not wallet account import. `viewOnly: true` records a tracking-only account; attaching a signer does not upgrade that flag.

## Manage lifetime

`accounts.list()` and `accounts.get({ accountId })` return stored account records. Use their IDs rather than casting arbitrary strings. `accounts.detachSigner` removes a wallet binding; disposing a binding does not dispose the caller's signer. Dispose a returned memory signer when the application is finished with it.

Clear application-owned mnemonic/passphrase byte arrays when no longer needed. Keep these inputs and viewing keys out of logs. Account removal requires `acknowledge: 'deletes-local-history'` and can reject while operations or locks are unresolved; it does not remove funds from the chain.
