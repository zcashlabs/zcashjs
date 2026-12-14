# React Native wallet

A wallet app on React Native keeps two secrets on the device: the key that encrypts the
wallet's storage, and the mnemonic that signs. The SDK stores neither. This page shows
where to keep them, then gives a complete wallet module: open, create or restore an
account, attach a signer, sync, receive, send and close, following the app between the
foreground and the background.

Set up the SDK and a native package first (see [Platforms](platforms.md#react-native)).
The examples use Expo modules: `expo-secure-store`, `expo-crypto` and `expo-file-system`.
A bare React Native app can install them as Expo modules, or use another
Keychain/Keystore library with the same settings.

## Secrets

| Secret | Made by | Stored as | Readable | Read by |
| --- | --- | --- | --- | --- |
| Storage key | `Crypto.getRandomBytes(32)` | hex, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` | after the first unlock since boot, also while locked | every open, background tasks too |
| Mnemonic | the user's BIP39 phrase | text, `WHEN_UNLOCKED_THIS_DEVICE_ONLY` and `requireAuthentication` | only unlocked, after Face ID, Touch ID or a fingerprint | foreground only, before signing |

### The storage key

The [storage key](wallet-runtime.md#encrypt-storage-at-rest) is 32 random bytes the app
makes once, on the wallet's first run. The SDK has no function that makes one, and
Hermes has no `crypto.getRandomValues`: draw the bytes from the platform's random source
with `expo-crypto` (`getRandomBytes` is synchronous and accepts up to 1024 bytes), or
`react-native-get-random-values` in a bare app. Never use `Math.random()`.

```ts
// In the app: `import * as Crypto from 'expo-crypto'` and `import * as SecureStore from 'expo-secure-store'`.
declare const Crypto: { getRandomBytes(byteCount: number): Uint8Array };
declare const SecureStore: {
  getItemAsync(key: string, options?: { keychainAccessible?: number }): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: { keychainAccessible?: number }): Promise<void>;
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: number;
};

const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], b => parseInt(b, 16));
// Background tasks open the wallet too, so the key must be readable while the device is locked.
const keyOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

/** The wallet's storage key: the stored one, or a new one, stored before it is used. */
export async function loadStorageKey(): Promise<Uint8Array> {
  // Rejects while the device is locked before its first unlock (iOS): "try later", not "no key".
  // Resolves null when there is no item, and on Android also when the item can no longer be decrypted.
  const stored = await SecureStore.getItemAsync('zcash.storage-key', keyOptions);
  if (stored) return fromHex(stored);
  const key = Crypto.getRandomBytes(32);
  await SecureStore.setItemAsync('zcash.storage-key', toHex(key), keyOptions);
  return key;
}
```

Store the key before the wallet first opens with it: a wallet created with a key the app
then fails to store cannot be opened again. A `null` from `getItemAsync` means only that
no readable key is stored now, not that the wallet is new: an existing wallet directory
can no longer be opened with a new key (`STORAGE_KEY_MISMATCH`). The
[wallet module](#wallet-module) sets such a wallet aside instead of opening it, and never
deletes it (see [a wallet without a readable key](#a-wallet-without-a-readable-key)). Clear the array (`key.fill(0)`) once
`createWalletClient` returns; the SDK keeps its own copy until the wallet closes.

### Accessibility: when the Keychain can read an item

On iOS, an item's accessibility class decides when the Keychain hands it out:

- `WHEN_UNLOCKED` and `WHEN_UNLOCKED_THIS_DEVICE_ONLY` (expo-secure-store's default is
  `WHEN_UNLOCKED`): only while the device is unlocked. A background task usually runs
  while the device is locked, so reading such an item there fails, and so does the work
  that needed it. Background sync, voting share passes and any other wallet work in a
  background task need the storage key, so it cannot use this class.
- `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`: from the first unlock after a restart until the
  next restart, locked or not. Use it for every item a background task reads. Before the
  first unlock the read rejects; treat that as "try later", not as a missing key.
- `THIS_DEVICE_ONLY`: the item stays on this device. It is not copied to a new phone
  through a backup, which matches the wallet directory, which is not backed up either
  (see [Platforms](platforms.md#react-native)). Avoid `ALWAYS`, which is deprecated.

On Android, `keychainAccessible` has no effect. expo-secure-store encrypts each item with
an Android Keystore key and keeps it in the app's own storage, which is readable once the
user has unlocked the device after boot, much like `AFTER_FIRST_UNLOCK`. The Keystore
key never leaves the device. expo-secure-store also excludes its items from Android Auto
Backup, unless the app has its own backup rules: then add its exclusion to them and set
the plugin's `configureAndroidBackup` to `false`.

On Android, `getItemAsync` resolves `null`, not a rejection, for an item that exists but
can no longer be read (expo-secure-store 14.2 for Expo SDK 53 and 58.0 for SDK 58,
`readJSONEncodedItem` in `SecureStoreModule.kt`):

- its Keystore key is missing, for example after the Keystore was reset or the app's
  data was restored without it: expo-secure-store **deletes the item** and returns `null`;
- the Keystore key cannot decrypt it (`BadPaddingException`): it also **deletes the item**;
- the Keystore key was permanently invalidated (`KeyPermanentlyInvalidatedException`),
  which happens to keys that require authentication when the lock screen or the enrolled
  biometrics change: the item stays, but it never decrypts again.

Other read failures reject. On iOS, `null` means the Keychain has no such item. So on
either platform a `null` storage key next to an existing wallet directory means the key
is lost, not that the wallet is new: never delete the wallet for it.

The wallet's files follow iOS data protection too: keep them readable after the first
unlock in the same way (see
[file protection and background work](platforms.md#storage-directories-file-protection-and-background-work)).

### The mnemonic behind biometrics

An app that signs on the device keeps the mnemonic, because
[`restoreSigner`](accounts-signers.md#restore-signing-after-reopening) needs it after
every launch. Store it with `requireAuthentication: true`, so reading it asks for Face
ID, Touch ID or a fingerprint:

- iOS ties the item to the biometrics enrolled now (`biometryCurrentSet`), without the
  device passcode as a fallback. It prompts when an existing item is read or updated.
  The app needs `NSFaceIDUsageDescription`: add `expo-secure-store` to the app config's
  `plugins`, with `faceIDPermission` for the text. Expo Go cannot use the option.
- Android requires user authentication for every use of the item's Keystore key.
- Enrolling another fingerprint or face, or removing them, invalidates the item:
  `getItemAsync` resolves `null` from then on. On Android it also resolves `null` when
  the item's Keystore key is missing or cannot decrypt it, as for the
  [storage key](#accessibility-when-the-keychain-can-read-an-item). The mnemonic is not
  lost, since the user has its written backup, but the app must ask for it again and
  store it again (the module below does this with `relinkMnemonic`, which checks the
  phrase against the account first). A `null` mnemonic never means the wallet is gone:
  leave the wallet directory alone. Delete the old item before storing the phrase again:
  iOS keeps the invalidated item, so expo-secure-store's write gets `errSecDuplicateItem`
  from `SecItemAdd` and falls back to `SecItemUpdate`, which needs the biometrics the item
  no longer accepts. (This failure has not been reproduced on a device; deleting first
  avoids it either way.)
- A cancelled or failed prompt rejects `getItemAsync`. That is the user's answer, not
  damaged storage: leave the item in place.
- `SecureStore.canUseBiometricAuthentication()` is `false` when the device has no
  biometrics enrolled; `requireAuthentication` cannot work then. Decide what the
  app does: store the mnemonic without it (the device passcode still guards a
  `WHEN_UNLOCKED_THIS_DEVICE_ONLY` item), or ask the user to set up biometrics.

A background task cannot show a prompt, so nothing a background task needs may require
authentication. That is why the storage key and the mnemonic are stored differently: a
background sync or share pass opens the wallet with the key alone and never signs. The
mnemonic can use the stricter `WHEN_UNLOCKED_THIS_DEVICE_ONLY`, because it is only read
in the foreground, when the user is about to sign.

Simulators and emulators can test the prompts. On the iOS Simulator, turn on Features >
Face ID (or Touch ID) > Enrolled, then answer a prompt with Matching or Non-matching Face.
On an Android emulator, enroll a fingerprint in the emulator's Settings, and touch the sensor from
the emulator's Extended controls > Fingerprint (or `adb -e emu finger touch 1`). Check the
behavior after a biometric change on a device too.

### Restore the signer on each launch

The wallet database keeps accounts, but not signers: after every launch, and every reopen
after the app was in the background, the account has no signer until the app attaches
one. Read the mnemonic when the user first signs, call
`wallet.accounts.restoreSigner({ accountId, mnemonic })`, attach the signer, and keep it
until the wallet closes. A browsing session then never prompts; the first send prompts
once.

### Mnemonic bytes

The SDK takes the mnemonic as UTF-8 bytes (`Uint8Array`), in `accounts.create`,
`accounts.import`, `restoreSigner` and the voting engine's `signer()`. Encode it right
before the call and clear the array in a `finally` block:

```ts
// Hermes provides TextEncoder; accounts-signers.md shows how to declare its type in a bare app.
declare class TextEncoder { encode(input?: string): Uint8Array }

export async function withMnemonicBytes<T>(phrase: string, use: (mnemonic: Uint8Array) => Promise<T>): Promise<T> {
  const mnemonic = new TextEncoder().encode(phrase);
  try {
    return await use(mnemonic);
  } finally {
    mnemonic.fill(0);
  }
}
```

expo-secure-store returns the phrase as a string, which JavaScript cannot clear: drop
every reference to it as soon as it is encoded, and never log it or keep it in state.

### Password-derived keys on Hermes

A storage key derived from a password needs a memory-hard KDF such as Argon2id or scrypt.
Hermes offers none: it has no `crypto.subtle` and no WebAssembly, and the SDK ships no
KDF. Doing it on Hermes would need all of:

- a native implementation (a native module running Argon2id or scrypt in C, Rust, Swift
  or Kotlin), off the JavaScript thread. A pure JavaScript KDF runs in Hermes'
  interpreter on the JavaScript thread: the UI freezes for the whole derivation, and
  parameters cheap enough to avoid that are too weak to slow down an attacker;
- memory and time parameters chosen for the slowest supported phone, a random salt per
  wallet stored next to it, and the parameters stored with the salt so they can be raised
  later;
- the password at every launch. A background task cannot ask for it, so background sync
  stops working unless the derived key is also kept in the Keychain, which brings back
  the random key's protection, not the password's.

Use a random key held in secure storage, as above. Its protection is the device's: the
Secure Enclave or Keystore, and the user's passcode.

## Wallet module

A complete wallet module for an Expo app, on testnet. It opens the wallet with the
stored key, creates or restores the account, attaches its signer, follows sync with
`watchSync`, shows a receive address, sends, and closes the wallet when the app goes to
the background, opening it again on return. Errors are handled by `code`. The UI renders
each `WalletState` it reports and calls the public methods. The app constructs it with
the directory to keep the wallet in: `noBackupDirectory()` from the native package it
installed (`@zcashlabs/zcash.js-native`, or `@zcashlabs/zcash.js-native-voting` in an app
that votes; see [Platforms](platforms.md#react-native)).

```ts
import {
  accountIndex, createLightClient, createWalletClient, formatZec, isZcashError, nativeProving, parseZec,
  resolveBirthday,
} from '@zcashlabs/zcash.js';
import type {
  AccountRecord, CreatedAccount, LightClient, MemorySigner, PaymentState, SignerBinding, SyncStatus, WalletClient,
} from '@zcashlabs/zcash.js';

// In the app: `import * as SecureStore from 'expo-secure-store'`, `import * as Crypto from 'expo-crypto'`,
// `import { Directory, File } from 'expo-file-system'` (on Expo SDK 53: from 'expo-file-system/next'),
// `import { AppState } from 'react-native'`, `import { entropyToMnemonic } from '@scure/bip39'`,
// `import { wordlist } from '@scure/bip39/wordlists/english.js'` and
// `import AsyncStorage from '@react-native-async-storage/async-storage'`. Hermes provides TextEncoder.
interface SecureStoreOptions { keychainAccessible?: number; requireAuthentication?: boolean; authenticationPrompt?: string }
declare const SecureStore: {
  getItemAsync(key: string, options?: SecureStoreOptions): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: SecureStoreOptions): Promise<void>;
  deleteItemAsync(key: string, options?: SecureStoreOptions): Promise<void>;
  canUseBiometricAuthentication(): boolean;
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: number;
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: number;
};
declare const Crypto: { getRandomBytes(byteCount: number): Uint8Array };
declare class Directory {
  constructor(...uris: string[]);
  readonly exists: boolean;
  create(): void;
  delete(): void;
  move(destination: Directory): void | Promise<void>; // returns nothing on SDK 53, a promise on SDK 58
}
declare class File { constructor(...uris: string[]); readonly exists: boolean }
type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';
declare const AppState: {
  currentState: AppStateStatus;
  addEventListener(type: 'change', listener: (state: AppStateStatus) => void): { remove(): void };
};
declare function entropyToMnemonic(entropy: Uint8Array, wordlist: string[]): string;
declare const wordlist: string[];
declare class TextEncoder { encode(input?: string): Uint8Array }
declare const AsyncStorage: {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

const ENDPOINT = 'https://testnet.zec.rocks:443';
const NETWORK = 'testnet';
const KEY = 'zcash.storage-key';
const MNEMONIC = 'zcash.mnemonic';
const SENDS = 'zcash.pending-sends';       // AsyncStorage: the sends not yet finished, by requestId
// Background tasks open the wallet too: readable after the first unlock, also while locked.
const keyOptions: SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
// Read only in the foreground, to sign: unlocked, and behind biometrics where the device has them.
const mnemonicOptions = (): SecureStoreOptions => ({
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  requireAuthentication: SecureStore.canUseBiometricAuthentication(),
  authenticationPrompt: 'Unlock your wallet to send',
});
const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], b => parseInt(b, 16));
const appError = (code: string, message: string) => Object.assign(Error(message), { code });

export type WalletState =
  | { kind: 'opening' | 'closed' | 'needs-account' }
  | { kind: 'needs-recovery' }               // the key was lost and the wallet set aside: restore from the phrase
  | { kind: 'syncing' | 'synced'; status: SyncStatus }
  | { kind: 'error'; code: string; message: string };
export type SendResult =
  | { kind: 'confirmed'; txids: string[] }
  | { kind: 'pending'; operationId: string; code: string } // signed, may be on its way: show "sending", call send again with the same requestId
  | { kind: 'paused' }                      // stopped before signing: call send again with the same requestId
  | { kind: 'review-required'; operationId: string } // recorded, never signed, no longer buildable: show it again, retire() it, then send anew
  | { kind: 'needs-attention'; code: string; operationId?: string } // refused, and may have paid: keep it, check history, never a new requestId
  | { kind: 'needs-mnemonic' }              // biometrics changed: ask for the backup, then relinkMnemonic
  | { kind: 'cancelled' }                   // the user dismissed the biometric prompt
  | { kind: 'failed'; code: string; operationId?: string }; // nothing was signed
/** The results that keep the send stored: the payment is not settled yet. */
const unsettled = new Set<SendResult['kind']>(['pending', 'paused', 'review-required', 'needs-attention']);
/** A payment handed to send(): stored before send() runs, cleared on its final result. */
export interface PendingSend { requestId: string; to: string; zec: string; operationId?: string }
/** What open() found unfinished from an earlier run, perhaps one the OS killed. */
export interface InFlight {
  sends: PendingSend[];         // show "sending"; resume each with send(to, zec, requestId): the same payment
  operations: PaymentState[];   // the wallet's unresolved operations: inspect with wallet.operations.resume
  lost: PendingSend[];          // stored for a wallet that is gone (set aside, reinstalled): never resend, check history
}
/** Another module that uses the open wallet, such as voting: told after each open and before each close. */
export interface WalletUser { opened(wallet: WalletClient): void; closing(): Promise<void> }

/**
 * Runs `read` again, at most 3 times in all, while it fails with an error the SDK marks
 * `retryable` (STORAGE_BUSY "Wallet changed during the status read", when the module's own
 * watchSync writes meanwhile), or CURSOR_STALE: a listing that met such a write starts over.
 * `again` can refuse a retry. Any other error, or the third failure, passes through.
 */
async function retrying<T>(read: () => Promise<T>, again: (error: unknown) => boolean = () => true): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await read(); } catch (error) {
      const transient = isZcashError(error) && (error.retryable || error.code === 'CURSOR_STALE');
      if (!transient || attempt === 3 || !again(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 250 * attempt));
    }
  }
}

/** The payment's operation when the error leaves it signed: a step with a txid has finalized
 * bytes, which may have reached the network or may still be dispatched. An unread state counts too. */
function signedOperation(error: unknown) {
  if (!isZcashError(error) || error.operationId === undefined) return undefined;
  const steps = error.paymentState?.steps;
  return steps === undefined || steps.some(step => step.txid !== null) ? error.operationId : undefined;
}

/** Encodes the phrase as UTF-8 bytes for one call and clears them afterwards. */
async function withBytes<T>(phrase: string, use: (mnemonic: Uint8Array) => Promise<T>): Promise<T> {
  const mnemonic = new TextEncoder().encode(phrase);
  try { return await use(mnemonic); } finally { mnemonic.fill(0); }
}

/**
 * Stores the phrase behind biometrics. The old item goes first: after a biometric change iOS
 * keeps it but cannot update it, so writing over it would fail.
 */
async function storeMnemonic(phrase: string) {
  await SecureStore.deleteItemAsync(MNEMONIC);
  await SecureStore.setItemAsync(MNEMONIC, phrase, mnemonicOptions());
}

/** Roughly the height at `date`: blocks come every 75 s; a day and 10% early, to be safe. */
async function heightAt(light: LightClient, date: Date) {
  const { height } = await light.getTip();
  return Math.max(1, height - Math.ceil(Math.max(0, Date.now() - date.getTime()) / 75_000 * 1.1) - 1152);
}

/**
 * The stored key, or a new one. A rejection (locked before the first unlock) is "try later".
 * `null` is no key now: none yet, or one that is lost (on Android, expo-secure-store returns
 * `null` for an item it can no longer decrypt). A wallet left without its key is moved aside,
 * never deleted: it holds the operation journal and payments not yet broadcast.
 */
async function storageKey({ wallet, unreadable }: { wallet: string; unreadable: string }) {
  const stored = await SecureStore.getItemAsync(KEY, keyOptions);
  if (stored) return fromHex(stored);
  if (['wallet.db', 'wallet.db-journal'].some(name => new File(`file://${wallet}/${name}`).exists)) {
    const aside = new Directory(`file://${unreadable}`);
    if (!aside.exists) aside.create();
    await new Directory(`file://${wallet}`).move(new Directory(`file://${unreadable}/${Date.now()}`));
    if (new Directory(`file://${wallet}`).exists) throw appError('WALLET_NOT_SET_ASIDE', 'The wallet has no key and could not be moved');
  }
  const key = Crypto.getRandomBytes(32);
  await SecureStore.setItemAsync(KEY, toHex(key), keyOptions);
  return key;
}

export class MobileWallet {
  private wallet: WalletClient | null = null;
  private account: AccountRecord | null = null;
  private signer: Promise<{ signer: MemorySigner; binding: SignerBinding }> | null = null;
  private foreground = new AbortController();
  private watching: Promise<void> = Promise.resolve();
  private queue: Promise<void> = Promise.resolve();
  private subscription: { remove(): void } | null = null;
  private readonly users = new Set<WalletUser>();
  private reopened = false;                // one automatic reopen per foreground: never a loop
  private saving: Promise<void> = Promise.resolve(); // writes to SENDS, one at a time
  private found: InFlight | null = null;
  /** `directory`: `noBackupDirectory()`, from the native package the app installed. */
  constructor(private readonly directory: string, private readonly report: (state: WalletState) => void) {}

  private paths() {
    return {
      wallet: `${this.directory}/wallet`,
      unreadable: `${this.directory}/wallet-unreadable`, // wallets whose key was lost, set aside
      params: `${this.directory}/zcash-params`,
    };
  }

  /** Opens the wallet in the foreground, closes it in the background and reopens it on return. */
  start() {
    this.subscription = AppState.addEventListener('change', state => {
      // 'inactive' (a Face ID prompt, the app switcher, a call on iOS) is not 'background': keep going.
      if (state === 'active') { this.reopened = false; void this.enqueue(() => this.open()); }
      else if (state === 'background') { this.foreground.abort(); void this.enqueue(() => this.close()); }
    });
    // Launched in the background (to run a background task): stay closed until 'active'.
    return AppState.currentState === 'active' ? this.enqueue(() => this.open()) : this.queue;
  }

  /** The open wallet; null while the app is in the background, before an open and after a close. */
  get current() { return this.wallet; }

  /** Unfinished sends and operations, found by the last open; null while closed. */
  get inFlight() { return this.found; }

  /** Shares the open wallet with another module, such as voting. Returns the function that stops sharing. */
  use(user: WalletUser) {
    this.users.add(user);
    if (this.wallet) user.opened(this.wallet);
    return () => { this.users.delete(user); };
  }

  async stop() {
    this.subscription?.remove();
    this.foreground.abort();
    await this.enqueue(() => this.close());
  }

  /** Opening and closing run one at a time, so a reopen waits for the close before it. */
  private enqueue(step: () => Promise<void>) {
    this.queue = this.queue.then(step).catch(error => this.failed(error));
    return this.queue;
  }

  private async open() {
    if (this.wallet) return;
    this.report({ kind: 'opening' });
    this.foreground = new AbortController();
    const { wallet: path, unreadable, params } = this.paths();
    const key = await storageKey({ wallet: path, unreadable });
    let wallet: WalletClient;
    try {
      wallet = await createWalletClient(ENDPOINT, {
        network: NETWORK, storage: { kind: 'native-filesystem', path, encryptionKey: key },
        proving: nativeProving({ directory: params }),
      });
    } finally { key.fill(0); }             // the SDK keeps its own copy until close
    let account: AccountRecord | undefined;
    let found: InFlight;
    try {
      [account] = await wallet.accounts.list();
      found = await this.unfinished(wallet, account);
    } catch (error) {
      await wallet.close().catch(() => undefined); // never keep a wallet that failed to open
      throw error;
    }
    this.wallet = wallet;
    this.account = account ?? null;
    this.found = found;
    if (account) this.follow(wallet);
    else this.report({ kind: new Directory(`file://${unreadable}`).exists ? 'needs-recovery' : 'needs-account' });
    for (const user of this.users) user.opened(wallet);
  }

  /**
   * The sends stored by earlier runs and the wallet's unresolved operations. A stored send whose
   * operation finished is cleared. Without an account the wallet is new (first run, reinstall, or
   * one set aside): its stored sends were another wallet's, and are cleared as `lost`.
   */
  private async unfinished(wallet: WalletClient, account: AccountRecord | undefined): Promise<InFlight> {
    const operations = await retrying(async () => {   // a stale cursor restarts the whole listing
      const all: PaymentState[] = [];
      let cursor: string | undefined;
      do {
        const page = await wallet.operations.list({ limit: 200, ...(cursor ? { cursor } : {}) });
        all.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return all;
    });
    const done = (operation: PaymentState) => operation.phase === 'complete' || operation.phase === 'abandoned';
    const finished = new Set(operations.filter(done).map(operation => operation.operationId));
    const sends: PendingSend[] = [], lost: PendingSend[] = [];
    await this.storeSends(stored => {
      for (const send of Object.values(stored)) {
        if (!account) lost.push(send);
        else if (!send.operationId || !finished.has(send.operationId)) { sends.push(send); continue; }
        delete stored[send.requestId];
      }
    });
    return { sends, operations: operations.filter(operation => !done(operation)), lost };
  }

  /** Changes the stored sends. Writes run one at a time, so concurrent sends never lose each other's. */
  private storeSends(change: (stored: Record<string, PendingSend>) => void) {
    const write = this.saving.then(async () => {
      const stored: Record<string, PendingSend> = JSON.parse(await AsyncStorage.getItem(SENDS) ?? '{}');
      change(stored);
      await AsyncStorage.setItem(SENDS, JSON.stringify(stored));
    });
    this.saving = write.catch(() => undefined);
    return write;
  }

  /** Deletes the wallets set aside after their key was lost. Only after the user restored and checked payments. */
  discardUnreadableWallets() {
    const aside = new Directory(`file://${this.paths().unreadable}`);
    if (aside.exists) aside.delete();
  }

  private async close() {
    const wallet = this.wallet;
    if (!wallet) return;
    this.wallet = null;
    this.account = null;
    this.found = null;
    this.foreground.abort();               // ends watchSync, a send at its next safe point, and waits
    const signer = this.signer;
    this.signer = null;
    await Promise.allSettled([...this.users].map(user => user.closing())); // they finish with the wallet first
    await this.watching;
    const held = await signer?.catch(() => undefined);
    try { await held?.binding.dispose(); } finally {
      try { await wallet.close(); } finally { await held?.signer.dispose(); }
    }
    this.report({ kind: 'closed' });
  }

  /** Scans in the foreground for as long as the wallet is open; statuses drive the UI. */
  private follow(wallet: WalletClient) {
    const signal = this.foreground.signal;
    this.watching = (async () => {
      try {
        for await (const status of wallet.watchSync({ signal })) {
          // Sends need the tip scanned and every transaction enhanced; the watcher finishes enhancing on a later poll.
          const synced = status.targetReached && status.enhancement.actionable === 0;
          this.report({ kind: synced ? 'synced' : 'syncing', status }); // lastError: retried by the watcher
        }
      } catch (error) {
        // The watcher's next pass meets a wallet that any call invalidated: reopen it. Other terminal
        // errors wait for the next foreground.
        if (!signal.aborted && !this.reopen(wallet, error)) this.failed(error);
      }
    })();
  }

  private opened() {
    if (!this.wallet) throw Error('The wallet is closed');
    return this.wallet;
  }

  /** A new account, after the user has written down the phrase. False when they did not confirm. */
  async createAccount(confirmBackup: (phrase: string) => Promise<boolean>) {
    const wallet = this.opened();
    // A birthday at the tip lets create() run before the first sync; without one it fails SYNC_REQUIRED.
    const light = await createLightClient(ENDPOINT, { network: NETWORK });
    const { signal } = this.foreground;
    const birthday = await resolveBirthday({ light, firstScanHeight: (await light.getTip({ signal })).height, signal });
    const phrase = entropyToMnemonic(Crypto.getRandomBytes(32), wordlist); // 24 words
    if (!await confirmBackup(phrase)) return false;
    await this.adopt(wallet, phrase, await withBytes(phrase, mnemonic => wallet.accounts.create({ mnemonic, birthday })));
    return true;
  }

  /**
   * An existing account, from its phrase, scanned from the height it was first used at, or from
   * a date shortly before that. Scanning starts there: the earlier, the more to download.
   * Only the seed's first account (index 0) is restored: this module holds one account.
   */
  async restoreAccount(phrase: string, from: { height: number } | { date: Date }) {
    const wallet = this.opened();
    const light = await createLightClient(ENDPOINT, { network: NETWORK });
    const firstScanHeight = 'height' in from ? from.height : await heightAt(light, from.date);
    const birthday = await resolveBirthday({ light, firstScanHeight });
    const created = await withBytes(phrase, mnemonic =>
      wallet.accounts.import({ mnemonic, accountIndex: accountIndex(0), birthday })); // INVALID_MNEMONIC: ask again
    await this.adopt(wallet, phrase, created);
  }

  /** Attaches the new account's signer, starts following sync, and stores the phrase. */
  private async adopt(wallet: WalletClient, phrase: string, { account, signer }: CreatedAccount) {
    await this.hold(wallet, this.bind(wallet, account, signer));
    this.account = account;
    this.follow(wallet);
    // Last: if storing fails, the account still exists and the next send asks for the phrase.
    await storeMnemonic(phrase);
  }

  private async bind(wallet: WalletClient, account: AccountRecord, signer: MemorySigner) {
    try {
      const binding = await wallet.accounts.attachSigner({ accountId: account.id, signer });
      if (binding.state !== 'ready') { await binding.dispose(); throw Error('The account cannot sign'); }
      return { signer, binding };
    } catch (error) { await signer.dispose(); throw error; }
  }

  /** Keeps an attached signer until the wallet closes; close() disposes it. */
  private hold(wallet: WalletClient, attached: Promise<{ signer: MemorySigner; binding: SignerBinding }>) {
    if (this.wallet !== wallet) {                  // closed meanwhile: attaching fails with CLOSED
      return attached.then(held => held.binding.dispose().then(() => held.signer.dispose())
        .then(() => { throw appError('CLOSED', 'The wallet closed'); }));
    }
    this.signer = attached;
    attached.catch(() => { if (this.signer === attached) this.signer = null; }); // the next send asks again
    return attached;
  }

  /** The account's signer: restored from the stored mnemonic once per open, behind biometrics. */
  private signing(wallet: WalletClient, account: AccountRecord) {
    return this.signer ?? this.hold(wallet, (async () => {
      const phrase = await SecureStore.getItemAsync(MNEMONIC, mnemonicOptions()) // prompts for biometrics
        .catch(() => { throw appError('AUTH_FAILED', 'Biometric authentication failed or was cancelled'); });
      if (phrase === null) throw appError('NEEDS_MNEMONIC', 'The stored mnemonic is gone');
      const signer = await withBytes(phrase, mnemonic => wallet.accounts.restoreSigner({ accountId: account.id, mnemonic }));
      return this.bind(wallet, account, signer);
    })());
  }

  /** After biometrics changed: checks the user's backup against the account, then stores it again. */
  async relinkMnemonic(phrase: string) {
    const wallet = this.opened();
    const account = this.account;
    if (!account) throw Error('The wallet has no account');
    const signer = await withBytes(phrase, mnemonic =>
      wallet.accounts.restoreSigner({ accountId: account.id, mnemonic })); // ACCOUNT_KEY_MISMATCH: not this wallet's
    if (this.signer) await signer.dispose(); else await this.hold(wallet, this.bind(wallet, account, signer));
    await storeMnemonic(phrase);
  }

  /** The address to show for receiving: the current one, or a new one the first time. */
  async receive() {
    const wallet = this.opened();
    if (!this.account) throw Error('The wallet has no account');
    const args = { accountId: this.account.id,
      request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' } } as const;
    return await wallet.addresses.current(args) ?? (await wallet.addresses.next(args)).address;
  }

  /**
   * What the account holds and what `send` can spend now, in ZEC, or null until the account is
   * scanned. `legacyOrchard`: part of `total` is legacy Orchard, which this SDK can never spend.
   */
  async balance() {
    const wallet = this.opened();
    if (!this.account) throw Error('The wallet has no account');
    const accountId = this.account.id;
    const { amounts } = await retrying(() => wallet.getBalance({ accountId }));
    if (amounts === null) return null;
    return {
      total: formatZec(amounts.total),
      spendable: formatZec(amounts.ironwood.spendable), // the default policy spends Ironwood only
      legacyOrchard: amounts.unsupportedLegacy !== null,
    };
  }

  /**
   * Sends `zec` to `to`. `requestId` names this one payment: reuse it to finish the same payment.
   * The send is stored first, so a launch after the app was killed finds it in `inFlight`; it
   * stays stored while the result is `pending`, `paused`, `review-required` or `needs-attention`.
   * A stored send keeps its first `to` and `zec`: the same requestId never names another payment.
   */
  async send(to: string, zec: string, requestId: string): Promise<SendResult> {
    const wallet = this.opened();
    const account = this.account;
    if (!account) throw Error('The wallet has no account');
    // Never sign what is not stored: if storing fails, send() rejects before anything is signed.
    await this.storeSends(stored => { stored[requestId] ??= { requestId, to, zec }; });
    const result = await this.attempt(wallet, account, to, zec, requestId);
    if (!unsettled.has(result.kind)) {
      // Final: confirmed, failed, or stopped before the wallet recorded anything.
      // A send left stored by a failed write shows as "sending" next launch; resuming it is safe.
      await this.storeSends(stored => { delete stored[requestId]; }).catch(() => undefined);
      if (this.found) this.found.sends = this.found.sends.filter(send => send.requestId !== requestId);
    }
    return result;
  }

  private async attempt(wallet: WalletClient, account: AccountRecord, to: string, zec: string, requestId: string): Promise<SendResult> {
    const signal = this.foreground.signal;
    let dispatched: string | undefined;    // the operationId once wallet.send has returned
    try {
      await this.signing(wallet, account);
      // Retried with the same requestId only while nothing is signed: the wallet then finds the
      // recorded proposal by its idempotencyKey, so a retry continues it and never signs twice.
      const pending = await retrying(
        () => wallet.send({ accountId: account.id, to, amount: parseZec(zec), idempotencyKey: requestId, signal }),
        error => !signal.aborted && signedOperation(error) === undefined);
      const operationId = dispatched = pending.operationId;
      // Lets the next open drop the stored send once its operation is complete. A hint only.
      await this.storeSends(stored => { stored[requestId] = { requestId, to, zec, operationId }; })
        .catch(() => undefined);
      const confirmed = await pending.wait({ confirmations: 1, timeoutMs: 900_000, signal }); // watchSync keeps scanning
      return { kind: 'confirmed', txids: confirmed.transactions.map(step => step.txid) };
    } catch (error) {
      const reopening = this.reopen(wallet, error);
      const code = (error as { code?: string }).code ?? 'APP';
      if (code === 'NEEDS_MNEMONIC') return { kind: 'needs-mnemonic' };
      if (code === 'AUTH_FAILED') return { kind: 'cancelled' };       // the item stays; the next send asks again
      // A proposal recorded under this requestId by an earlier run (killed before signing) that
      // the wallet can no longer build: retrying never finishes it. Read it: never signed means review.
      if (code === 'STALE_PROPOSAL' && dispatched === undefined && isZcashError(error) && error.operationId) {
        const operationId = error.operationId;
        const state = await retrying(() => wallet.operations.get({ operationId })).catch(() => undefined);
        if (state?.phase === 'proposed' && state.steps.every(step => step.txid === null)) {
          return { kind: 'review-required', operationId: error.operationId };
        }
      }
      // The requestId is the wallet's, for a payment it cannot match to this one: it may be signed.
      if (code === 'IDEMPOTENCY_CONFLICT' && dispatched === undefined) {
        const operationId = (error as { operationId?: string }).operationId;
        return { kind: 'needs-attention', code, ...(operationId ? { operationId } : {}) };
      }
      // TIMEOUT (the wait gave up, the payment did not), SUBMISSION_UNKNOWN, OBSERVATION_UNAVAILABLE,
      // SYNC_REQUIRED after signing, ABORTED, CLOSED, RUNTIME_UNAVAILABLE...: never a new requestId.
      const operationId = dispatched ?? signedOperation(error);
      if (operationId) return { kind: 'pending', operationId, code };
      if (code === 'ABORTED' || code === 'CLOSED' || reopening) return { kind: 'paused' };
      if (!isZcashError(error)) throw error;
      // INSUFFICIENT_FUNDS, SIGNER_REJECTED, ...
      return { kind: 'failed', code: error.code, ...(error.operationId ? { operationId: error.operationId } : {}) };
    }
  }

  /**
   * After `review-required`, once the user has seen the payment again: retires its unsigned
   * proposal (its inputs unlock) and clears the stored send. Sending it again is a new payment,
   * under a new requestId. ROLE_PRECONDITION: something was built meanwhile; it stays stored.
   */
  async retire(requestId: string, operationId: string) {
    const wallet = this.opened();
    const state = await wallet.operations.abandon({ operationId });
    await this.storeSends(stored => { delete stored[requestId]; });
    if (this.found) this.found.sends = this.found.sends.filter(send => send.requestId !== requestId);
    return state;
  }

  /**
   * After an error whose recovery is 'reopen' the wallet is unusable, and every later call on it
   * fails with CLOSED: close it and open it again. Our own close() clears this.wallet first.
   */
  private reopen(wallet: WalletClient, error: unknown) {
    const code = (error as { code?: string }).code;
    if (this.reopened || this.wallet !== wallet
      || !(isZcashError(error) && error.recovery === 'reopen' || code === 'CLOSED')) return false;
    this.reopened = true;
    void this.enqueue(async () => {
      if (this.wallet !== wallet) return;  // closed or reopened meanwhile
      await this.close().catch(() => undefined); // its runtime is gone: closing may fail
      for (let attempt = 1; ; attempt++) {
        try { return await this.open(); } catch (error) {
          // STORAGE_BUSY: the old runtime is still releasing the directory.
          if (!isZcashError(error) || error.code !== 'STORAGE_BUSY' || attempt === 5) throw error;
          await new Promise(resolve => setTimeout(resolve, 1_000));
        }
      }
    });
    return true;
  }

  private failed(error: unknown) {
    if (!isZcashError(error)) return this.report({ kind: 'error', code: 'APP', message: String(error) });
    switch (error.code) {
      case 'ABORTED': case 'CLOSED': return;  // left the foreground, or closing
      case 'STORAGE_BUSY': return this.report({ kind: 'error', code: error.code, message: 'The wallet is busy: try again' });
      case 'TRANSPORT_ERROR': case 'TIMEOUT': return this.report({ kind: 'error', code: error.code, message: 'Offline' });
      default: return this.report({ kind: 'error', code: error.code, message: error.message });
    }
  }
}
```

The module keeps its secrets as [above](#secrets): the storage key is read on every open,
in the foreground or in a background task, and never needs a prompt; the mnemonic is
read only to sign, behind biometrics, and its bytes are cleared after each call.

The module runs in this repository's tests, against the native library in a simulated
React Native environment, with stand-ins for the Expo modules and `AppState`
(`tests/react-native/guide-modules.check.js`): offline, and on request against testnet,
where it restores and creates accounts, syncs them and has a send refused for lack of
funds. It has not been run in an app on a device.

It reports `synced` once the tip is scanned and every transaction found is enhanced, the
state a send needs: before that, `send` fails with `SYNC_REQUIRED`. Enhancement left
pending at the tip finishes with a later block.

### Restoring an account

`restoreAccount` takes the height the account was first used at, or a date shortly before
it, and has no default. Without one the wallet would scan the whole chain
(`'fullScan'`), about 15 GB of download (see
[data and battery for the first sync](platforms.md#data-and-battery-for-the-first-sync)).
Ask the user when they made the wallet; a month and year is enough. A date a little early
only costs a longer scan, one too late misses what the account received before it. A date
before mid-2022 still means gigabytes: before restoring from one, check the connection
(`isConnectionExpensive` from `@react-native-community/netinfo` is `true` on cellular data
and metered Wi-Fi) and offer to wait for Wi-Fi.

It restores only the seed's first account, `accountIndex(0)`, the one `createAccount`
makes and most wallets use. Funds another wallet received on later accounts of the same
seed (index 1 and up) are not found. An app that supports those imports each index it
needs with `wallet.accounts.import`, with the same phrase and birthday, and keeps a
signer per account.

A restored account shows legacy Orchard funds, but this SDK cannot spend them or move
them: it has no legacy Orchard proving and no migration. They count in `total` and never
in `spendable`, and `balance()` sets `legacyOrchard`. Most shielded mainnet funds from
before Ironwood are Orchard, so expect this after many restores, and tell the user to
spend or move those funds with the wallet they came from.

### Balance

`balance()` returns `total`, the account's balance in every pool, and `spendable`, what
`send` can use now. Show `spendable` as the amount to send from. They differ by funds that
are not yet confirmed or are locked by a pending payment, by Sapling and transparent funds,
which the default Ironwood-only policy does not spend, and by legacy Orchard funds, which no
policy spends. When `legacyOrchard` is `true`, warn that part
of the total cannot be sent from this wallet. See
[balances](queries.md#spendable-balance-and-legacy-funds) for the figures behind them.

### Proving parameters

The module opens the wallet with the default Ironwood-only transaction policy, whose
proofs never load the Sapling parameters, so `send` downloads nothing. `nativeProving`
only names the directory where they would be. An app that opens the wallet with a
`transactionPolicy` that sends from or to Sapling needs the parameters (about 51 MB)
before its first Sapling proof, which otherwise fails with `ASSET_UNAVAILABLE`. Give such
an app an explicit step, outside `send`, that tells the user, suggests Wi-Fi and calls
`prepareProving` from [Platforms](platforms.md#proving-parameters) with the same
directory, once. Files already there are not downloaded again.

### Foreground and background

`start()` opens the wallet only if the app is in the foreground (`AppState.currentState`
is `active`), and listens to `AppState`. When the OS starts the app in the background to run
a background task, the module stays closed until the app becomes `active`, so the task can
open the wallet itself.

- **`background`**: the module aborts its foreground work and closes the wallet. Aborting
  ends `watchSync`, and stops a send at its next safe point and its wait for
  confirmation. `close()` waits for the work it accepted, disposes the signer binding and
  the signer, and releases the wallet's directory and file locks, which iOS requires of a
  suspended app in an App Group container. iOS suspends the app seconds after it leaves the
  foreground; a close still in progress then finishes when the app returns.
- **`active`**: the module opens the wallet again and resumes `watchSync`. The reopen waits
  for the close before it, through the same queue, so it never meets the wallet's own lock
  (`STORAGE_BUSY`).
- **`inactive`** is not `background`. iOS reports it while the biometric prompt is up, so
  a module that closed on every state other than `active` would close the wallet in the
  middle of a send.

After a reopen the account has no signer until the next send reads the mnemonic again.

`current` is the open wallet, or `null` while the app is in the background. Code that
uses the wallet takes it from `current` each time instead of keeping it. Another module
that needs the wallet for longer, such as the [voting module](voting.md#react-native-example),
calls `use()` instead of opening the wallet a second time (that would fail with
`STORAGE_BUSY`): its `opened` runs after every open, and its `closing` runs, and is waited
for, before every close, so it stops its work while the wallet is still open.

A send interrupted by the background before signing returns `{ kind: 'paused' }`. The
payment is recorded in the wallet: call `send` again with the same `requestId`, `to` and
amount to continue the same payment rather than starting a second one (see
[operations](operations.md#reopen-and-discover-work)). The module keeps the send stored
for that, as below.

### Sending, failed, and paying twice

Once a payment is signed it may reach the network even when `send` cannot tell. The module
returns `{ kind: 'pending', operationId, code }` for any error after `wallet.send` returned,
and for any error whose `paymentState` has a step with a `txid` (finalized bytes) or that
carries an `operationId` without a state. That covers `TIMEOUT` from the wait (the
15-minute `timeoutMs` belongs to the wait only; a timeout does not cancel the payment),
`SUBMISSION_UNKNOWN`, `SUBMISSION_REJECTED`, `OBSERVATION_UNAVAILABLE`, `SYNC_REQUIRED`
after signing, and an abort or a runtime failure after signing. Show it as "sending, will
confirm", never as "failed, try again". To retry, call `send` again with the **same**
`requestId`, `to` and amount: the wallet finds the recorded payment by its
`idempotencyKey`, and dispatches or observes the same signed bytes instead of making a
new payment. A new `requestId` would make a second payment. To inspect it without
retrying, call `wallet.operations.resume({ operationId })` (see
[unknown submission](operations.md#unknown-submission-and-cancellation)).

`{ kind: 'failed' }` means nothing was signed, for example `INSUFFICIENT_FUNDS`. Its
`operationId`, when present, names a recorded proposal whose inputs stay locked until
`lockExpiryHeight`; the same `requestId` continues it.

While `watchSync` runs, a read can meet its writes: the SDK then fails with an error marked
`retryable` (`STORAGE_BUSY`, "Wallet changed during the status read"), or a listing with
`CURSOR_STALE`. The module's `retrying` tries such a call up to three times: the open's
operation listing (from the start), `balance`, and `wallet.send` with the **same**
`requestId` while nothing is signed. Other errors, and a third failure, are reported as
they are.

Two results keep the send stored without being "sending":

- `{ kind: 'review-required', operationId }`: an earlier run recorded the proposal and was
  killed before anything was signed, and the reopened wallet can no longer build it
  (`STALE_PROPOSAL`, recovery `review-new-proposal`). The module checks with
  `wallet.operations.get` that no step has a `txid`; retrying the same `requestId` would
  meet the same proposal forever. Show the payment to the user again. `retire(requestId,
  operationId)` abandons the unsigned proposal (`operations.abandon`, which releases its
  inputs) and clears the stored send; if the user still wants it, that is a new payment,
  sent under a **new** `requestId`. Until the user decides, the send stays stored. A stale
  error whose operation turns out signed, or cannot be read, stays `pending`.
- `{ kind: 'needs-attention', code }`: the wallet refused the `requestId`
  (`IDEMPOTENCY_CONFLICT`) because its recorded payment does not match this one, so the
  module cannot tell whether it already paid. It is never `failed`: the stored send stays,
  with its first `to` and amount (a later call never overwrites them). Check
  `inFlight.operations` and the history, or `wallet.operations.get` with its `operationId`,
  before the user pays again under a new `requestId`.

### After the app was killed

iOS ends a suspended app without warning, and Android can too. The `requestId` of a
payment in flight must outlive the process, or a retry after the next launch uses a new
one and the wallet makes a second payment. So the module stores each send's `requestId`,
`to` and amount in AsyncStorage (`zcash.pending-sends`) **before** `send` signs anything:
if storing fails, `send` rejects and nothing is signed. A `pending` or `paused` result keeps
the entry, with the payment's `operationId` once `wallet.send` has returned, and so do
`review-required` and `needs-attention` until the user resolves them. Any other
result is final for that `requestId` (`confirmed`, `failed`, or `cancelled` and
`needs-mnemonic`, which stop before the wallet records anything), and clears it.

Every open reads them back, with the wallet's unresolved operations
(`wallet.operations.list`, every page, without `complete` and `abandoned` ones), into
`inFlight`, which the UI reads after `start()` and after each `opening`:

- `inFlight.sends`: show each as "sending", and offer to finish it. Finishing is
  `send(to, zec, requestId)` with the stored values: the wallet finds the recorded payment
  by its `idempotencyKey`, so the same payment continues, never a second one. Do not offer
  "send again" with a new `requestId`, except after `retire` of a `review-required` send. A stored send whose operation is `complete` or
  `abandoned` is cleared on open.
- `inFlight.operations`: the wallet's own record of unfinished payments, including any the
  app never stored. Inspect one with `wallet.operations.resume({ operationId })` (from
  `current`), which never signs or broadcasts (see
  [operations](operations.md#reopen-and-discover-work)).
- `inFlight.lost`: sends stored for a wallet that is gone. An open that finds no account
  (a first run, a reinstall whose AsyncStorage came back from a backup, or a wallet
  [set aside](#a-wallet-without-a-readable-key)) clears the stored sends and lists them
  here. The new wallet has never seen their `requestId`, so sending one again would pay
  twice: tell the user to check the history once the restored account has synced.

AsyncStorage is not encrypted. It holds addresses and amounts, not secrets; an app that
treats them as private can keep them in its own encrypted store with the same steps.

### When the wallet must be reopened

An error whose `recovery` is `reopen` (`RUNTIME_UNAVAILABLE` after a native panic,
`STORAGE_ERROR`, `MIGRATION_REQUIRED`, `WORKER_CRASHED`; see
[recovery actions](errors-lifecycle.md#recovery-actions)) leaves the wallet unusable, and
every later call on it fails with `CLOSED`. When `send` or the `watchSync` watcher meets
such an error, or `CLOSED` from a wallet the module did not close, the module closes the
wallet and opens it again through the same queue, retrying `STORAGE_BUSY` while the old
runtime releases the directory. The watcher's next pass meets an invalidation from any
other call, so the UI sees `opening` and then `syncing` rather than silence. The module
reopens once per foreground: if the reopened wallet fails the same way, it reports the
error instead of reopening in a loop. After the reopen, check a send that was in progress
with the same `requestId`, as above.

### Background tasks

Background work (`expo-background-task`, `BGTaskScheduler` on iOS, `WorkManager` on Android)
runs without UI. In the task, open the wallet with the storage key and the same `proving`,
run one `wallet.sync()`, and close it. It never reads the mnemonic and never sends.
Pass `() => mobileWallet.current !== null` as `defineWalletSync`'s `inForeground`, so the
task skips its pass while the module has the wallet open. The key's
`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` class is what lets the task read it on a locked
phone. When the app is also running, its module may hold the wallet open: opening it again
in the task then fails with `STORAGE_BUSY`, and the task can skip its pass. See also
[file protection and background work](platforms.md#storage-directories-file-protection-and-background-work),
and [App lifecycle and background sync](platforms.md#app-lifecycle-and-background-sync) for
scheduling a pass, iOS background time and an Android foreground service.

### First run, reinstall and new devices

- **First run**: `storageKey` makes and stores a key, and the wallet opens empty
  (`needs-account`). The UI offers `createAccount` or `restoreAccount`. Both work before
  the wallet's first sync because both pass a birthday: `createAccount` resolves one at the
  current tip. `accounts.create({ mnemonic })` without a birthday instead takes it from the
  last completed sync and fails with `SYNC_REQUIRED` until one has run
  (see [accounts and signers](accounts-signers.md#recover-an-existing-mnemonic-account)).
- **A wallet directory without a readable key**: `storageKey` moves it aside and starts
  over, and the wallet opens as `needs-recovery` (see
  [below](#a-wallet-without-a-readable-key)). A rejected read is never taken as a lost key.
- **Reinstall on iOS**: Keychain items may outlive the app; the wallet directory does
  not. The wallet opens empty with the old key. A stored mnemonic may still be there, but
  ask for the phrase rather than rely on it.
- **A new phone**: the `THIS_DEVICE_ONLY` items and the wallet stay behind. The user
  restores from the phrase with `restoreAccount`.

### A wallet without a readable key

The storage key can be lost while the wallet stays: on Android, expo-secure-store
returns `null` for an item whose Keystore key is gone or can no longer decrypt it, and
deletes the item in most of those cases (see
[Accessibility](#accessibility-when-the-keychain-can-read-an-item)). The mnemonic item is
often lost at the same time, for the same reason. A wallet that `storageKey` finds
without a key can no longer be opened, but it is never deleted: it holds the
[operation journal](operations.md#reopen-and-discover-work), and with it payments that
were signed but not broadcast, in flight or waiting for confirmation, and their
idempotency keys.

- `storageKey` moves the directory, when it holds `wallet.db` or its journal, to
  `wallet-unreadable/<time>` beside it, makes a new key and opens a new, empty wallet. It
  never deletes the old one. If the move fails it throws, and opens nothing.
- `open()` then reports `needs-recovery` instead of `needs-account`, also when a
  background task did the move. Tell the user that the wallet must be restored from its
  written phrase, then call `restoreAccount`, with the account's first-use height where
  the user knows it. Do not offer `createAccount` here.
- Restoring brings back what the chain holds: funds, received notes and mined
  transactions. It does not bring back the old wallet's payments in flight. A payment
  that was broadcast appears once it is mined, as ordinary history; one signed but never
  broadcast is gone, and its inputs are spendable again. Tell the user to check recent
  payments in the history after the sync before paying again, rather than resending
  the ones they cannot see (see [operations](operations.md#reopen-and-discover-work)).
- Keep `wallet-unreadable` until the user has restored and checked those payments. Only
  its old key can open it, so on a device it is kept for support, or for an app that
  holds a copy of the key elsewhere. Call `discardUnreadableWallets()` when the user
  confirms, or keep it.
- A `null` mnemonic alone never moves or deletes anything: the next send returns
  `needs-mnemonic`, and `relinkMnemonic` stores the phrase again.

### Concurrent calls

A wallet admits 64 calls in flight at once by default (`runtime.maxQueuedJobs`); one more
fails at once with `RESOURCE_LIMIT`, and is not queued. Its single owner runs them one at a
time, so a screen whose components each call `accounts.list()` or `getBalance` when they
mount waits for them in turn rather than failing. Share one result between components
(load it once in the module and pass it down) rather than calling per component. When
many calls are expected at once, raise the limit through `runtime` when the wallet opens,
for example `runtime: { maxQueuedJobs: 128 }`. The wallet reserves 8 KiB of
`runtime.maxMemoryBytes` per admitted call, and `runtime.maxQueuedBytes` bounds the calls'
arguments together.

For a review screen before sending, use [reviewed proposals](proposals.md) in place of
`wallet.send({ accountId, to, amount })`. For voting from the same app, see the
[voting module](voting.md#react-native-example).
