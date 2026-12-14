# Receive addresses and viewing

## Issue an address from a wallet

```ts
import type { AccountRecord, WalletClient } from '@zcashlabs/zcash.js';

export async function receiveAddress(wallet: WalletClient, account: AccountRecord) {
  const issued = await wallet.addresses.next({
    accountId: account.id,
    request: { format: 'unified', transparent: 'omit', sapling: 'omit', ironwood: 'require' },
  });
  return issued.address;
}
```

This Ironwood-only address matches the endpoint wallet’s default spending policy. Request additional receivers only when your spending policy and network support those pools. Omitting receiver requirements still exposes all supported receivers; the SDK default is unchanged.

`next` commits address exposure before returning. Display the returned string in your receive UI or QR code. `current({ accountId, request })` is a local read returning a string or `null`; it does not allocate an address. `list` returns issued records. `at({ accountId, index, request })` exposes an exact derivation index and is a write.

Use `{ format: 'transparent' }` for a transparent address. Explicit unified receiver requirements can fail when the account lacks the required viewing components.

Transparent addresses come from the unused indices within the gap limit: the 10 indices after the last one that received funds. When all of them are exposed, `next` fails with `DISCOVERY_RANGE_UNSAFE` (`detail: 'ADDRESS_GAP_LIMIT'`) until one receives funds, so that a wallet restored from the seed still finds every transparent address you handed out. An account's default address is derived from its key, not allocated, so it can sit past the gap (index 10 or more for about 0.3% of seeds). Such accounts import and create normally: the wallet stores and checks every transparent address up to the default's, as other librustzcash wallets do.

A unified address that carries both a transparent and a Sapling receiver uses the same window: its index must be unexposed, inside the gap, and valid for Sapling (about half of indices are). This includes `next` with no receiver requirements, which asks for every receiver the account has. On any account it fails with `DISCOVERY_RANGE_UNSAFE` once those indices run out. On an account whose default address is past the gap, no index in the window is valid for Sapling, so it fails from the first call. Ask for the receivers separately instead: `{ format: 'unified', transparent: 'allow', sapling: 'require', ironwood: 'require' }` (or `transparent: 'omit'`) for a shielded address, and `{ format: 'transparent' }` for a transparent one. The window moves on once a transparent address in it receives funds. `list` still includes the account's default address, which has all its receivers.

### Receivers available by default

A mnemonic account (`accounts.create` or `accounts.import` with a mnemonic) has all three receivers: transparent (P2PKH), Sapling and Ironwood (encoded as an Orchard receiver). `{ format: 'unified' }`, or no `request`, asks for a unified address with all three, which uses the transparent gap window described above. A viewing-key import has the receivers its key and `enabledPools` carry. The Ironwood-only default is the endpoint wallet's spending policy, not a limit on addresses: a Sapling receiver is available under the defaults.

To choose receivers, name all three of `transparent`, `sapling` and `ironwood`; an omitted one has no default. A request that names only some, such as `{ format: 'unified', sapling: 'require' }`, fails with `INVALID_ARGUMENT` and `detail: 'ADDRESS_REQUEST_INCOMPLETE'`. Ask for a Sapling address this way:

```ts
import type { AccountRecord, WalletClient } from '@zcashlabs/zcash.js';

export async function saplingAddress(wallet: WalletClient, account: AccountRecord) {
  return wallet.addresses.next({
    accountId: account.id,
    request: { format: 'unified', transparent: 'omit', sapling: 'require', ironwood: 'omit' },
  });
}
```

At least one of `sapling` and `ironwood` must be `'require'`; `transparent` also accepts `'allow'`. Standalone `addresses.derive` and `addresses.find` apply the same rule.

## Bonsai (post-quantum transparent) addresses

From NU8, an account derived from a mnemonic can also hand out a Bonsai address: a Revision 2 unified address with a ZIP 333 post-quantum transparent receiver and an Ironwood receiver (`pqOnly: true` gives the Bonsai receiver alone). The Revision 2 address also appears in `addresses.list` with `receiverTypes` `['orchard', 'bonsai']`; ordinary `addresses.next` keeps working after it. Pass the account's phrase: the SDK derives the public post-quantum keys for this call only and stores only those keys and their commitments, never the phrase or the seed.

```ts
import type { AccountRecord, WalletClient } from '@zcashlabs/zcash.js';

export async function bonsaiAddress(wallet: WalletClient, account: AccountRecord, mnemonic: Uint8Array) {
  const { address, reused } = await wallet.addresses.bonsai({ accountId: account.id, mnemonic });
  if (reused) {
    // Every provisioned key is already exposed: this repeats an earlier address,
    // so payers who compare addresses can link payments to it.
    console.warn('Bonsai address reused: payments to it are linkable');
  }
  return address;
}
```

- `reused: true` is the ZIP 333 linkability warning: the account has no fresh post-quantum key left in its provisioned window, and the address shown is one already handed out. Show it only when linkable payments are acceptable.
- `UNSUPPORTED_POOL`: NU8 is not active at the wallet's next block (sync first, or the network has no NU8 activation).
- `SYNC_REQUIRED` on a restored or imported account. Only an account created for a new phrase with `accounts.create`, as that phrase's first account in the wallet, may issue before any scan: a new phrase cannot have received post-quantum payments. An imported phrase (`accounts.import` with a mnemonic), or a further `create` for a phrase the wallet already holds, may already have used post-quantum addresses, and issuing before discovering them could hand out a used one. Those accounts answer `SYNC_REQUIRED` until post-quantum discovery has run: restore with `bonsai.sync`, `bonsai.provision` when it asks, then `bonsai.sync` again (below), and issue once it is `complete`. Use `accounts.create` only for a phrase you have just generated.
- `SIGNER_MISMATCH`: the phrase is not this account's. `SIGNER_CAPABILITY_MISMATCH`: the account is a viewing-key import and has no seed.

### Discover Bonsai receipts

Bonsai receipts are not part of a plain `getBalance` or `sync`: post-quantum outputs are found by asking the light server's address index about each provisioned Bonsai receiver. `wallet.bonsai.sync` runs that discovery over the wallet's light client and stores what it finds; `wallet.bonsai.read` answers the stored result without a server request. A rewind (`rewind`, or a reorg the wallet repairs) withdraws discovery's coverage: until the next `bonsai.sync` covers the tip, `read` answers `{ balance: null, history: [] }` rather than receipts or spends from replaced blocks, as `getBalance` and `getHistory` with `bonsai: true` report `coverage: 'incomplete'`. `spendable` follows the wallet's `confirmations` policy (`createWalletClient({ confirmations })`), as `getBalance` does. The same discovery runs inside `sync({ bonsai: { accounts, discovery: 'public' } })`, and `getBalance({ accountId, bonsai: true })` adds the stored result with its coverage (#459).

Discovery is bounded per call, not by a supported history size. One `bonsai.sync` call runs at most 256 rounds, and each round asks about a bounded batch of receivers. Every server reply gathered during the call is kept and handed to the engine again each round, so a call's work grows faster than the history it reads. Those replies count against the worker queue limit `runtime.maxQueuedBytes` (each character of reply text is charged as four bytes) and against the engine's 64 MiB input limit, and they occupy WASM memory alongside the engine's own copies. Reaching a bound stops the call without silently truncating a history: a full worker queue fails `RESOURCE_LIMIT` with recovery `configure`, running out of rounds fails `RESOURCE_LIMIT` with recovery `sync`, and a reply set larger than the binding or engine input ceiling fails `INVALID_ARGUMENT` with recovery `correct-input`. Raising `maxQueuedBytes` does not lift the round bound, and raising it far can exhaust WASM memory first, so an account whose receiver history exceeds these bounds cannot currently be discovered in full.

```ts
import type { WalletClient, AccountRecord } from '@zcashlabs/zcash.js';

export async function bonsaiBalance(wallet: WalletClient, account: AccountRecord, mnemonic: Uint8Array) {
  let result = await wallet.bonsai.sync({ accountId: account.id });
  while (result.status === 'provision') {
    // More keys are needed: derive them from the phrase (no address is issued).
    await wallet.bonsai.provision({ accountId: account.id, mnemonic });
    result = await wallet.bonsai.sync({ accountId: account.id });
  }
  if (result.status === 'complete') return result.balance.spendable; // zatoshis, bigint
  return null;
}
```

- `complete`: `balance` (`spendable`, `locked`, `pending`, `total`, at `tipHeight`) and `history`, one entry per received output (`txid`, `outputIndex`, `keyIndex`, `value`, `minedHeight`, `spentBy`). Discovery commits as it goes, so a repeated or interrupted `sync` resumes and does not count a receipt twice.
- `provision` (`start`, `end`): keys in that index range must be derived from the phrase before discovery can continue. `wallet.bonsai.provision({ accountId, mnemonic, passphrase? })` derives and stores them and issues no address (`provisioned: false` when nothing was missing), so it works for a restored account before discovery completes. A restored account then issues its first Bonsai address with `addresses.bonsai` once `sync` is `complete`; issuing earlier still answers `SYNC_REQUIRED`.
- `METHOD_NOT_SUPPORTED`: the light server does not report `pqTransparentSupport`. The SDK checks this before sending any receiver to the server, since such a server would answer an empty history rather than an error.
- `SYNC_REQUIRED`: the server's index is behind the wallet or the chain changed during the read; sync again.
- `OBSERVATION_UNAVAILABLE`: the wallet has no light client.
- `ACCOUNT_NOT_FOUND`, or `SIGNER_CAPABILITY_MISMATCH` for a viewing-key import, which has no post-quantum keys: `sync` and `read` refuse such an account alike, and the wallet stays usable.
- `STORAGE_ERROR`: the wallet's stored discovery state cannot be read. `PROTOCOL_MISMATCH` is reserved for a light-server answer that does not decode.

The server learns each receiver it is asked about, as with transparent address reads.

## Derive without a wallet database

```ts
import { accountFromViewingKey, addresses, diversifierIndex } from '@zcashlabs/zcash.js';
import type { Network } from '@zcashlabs/zcash.js';

export async function deriveAddress(network: Network, encoded: string) {
  const account = await accountFromViewingKey({
    network, format: 'ufvk', encoded, enabledPools: ['transparent', 'sapling', 'ironwood'],
  });
  try {
    return await addresses.find({
      account,
      start: diversifierIndex(0n),
      maxAttempts: 100,
      request: { format: 'unified' },
    });
  } finally {
    await account.viewing.dispose();
  }
}
```

Standalone derivation does not record address exposure in a wallet. Prefer wallet address methods for wallet receive flows. `addresses.derive` tries an exact index; `find` performs a bounded search. `addresses.decode` inspects an address, and `addresses.selectReceiver` chooses a supported receiver for a consensus context.

`viewing.toIncoming({ account })` creates a separate incoming-viewing descriptor. Dispose each descriptor's viewing handle independently. `viewing.export` requires explicit `acknowledge: 'discloses-viewing-authority'` because a viewing key reveals private account information.

## Inspect and select a receiver

Use a reviewed proposal's context when available. For standalone selection,
derive one from the registered network and intended transaction height:

```ts
import { addresses, getConsensusContext } from '@zcashlabs/zcash.js';
import type { Network, Pool } from '@zcashlabs/zcash.js';

export async function receiver(network: Network, targetHeight: number, encoded: string, pool: Pool) {
  const context = getConsensusContext({ network, targetHeight });
  const address = await addresses.decode({ network, address: encoded });
  return addresses.selectReceiver({ address, pool, context });
}
```

Decoding exposes known receivers and unknown typecodes. A decodable address is not automatically usable for every pool or transaction context.
