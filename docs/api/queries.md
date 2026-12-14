# Balances, history, and inventory

Wallet queries describe the local database at its scan state. Sync first when your UI needs current chain data.

```ts
import { formatZec } from '@zcashlabs/zcash.js';
import type { AccountRecord, WalletClient } from '@zcashlabs/zcash.js';

export async function accountOverview(wallet: WalletClient, account: AccountRecord) {
  const balance = await wallet.getBalance({ accountId: account.id });
  const history = await wallet.getHistory({ accountId: account.id, limit: 50 });
  const { amounts } = balance;
  return {
    totalZec: amounts === null ? null : formatZec(amounts.total),
    // What send can use under the default Ironwood-only policy; see below for other policies.
    spendableZec: amounts === null ? null : formatZec(amounts.ironwood.spendable),
    legacyOrchard: amounts !== null && amounts.unsupportedLegacy !== null, // counted in total, never spendable
    scan: balance.scan,
    history,
  };
}
```

A `null` amount means unavailable accounting, not zero. Pool balances distinguish spendable, locked, pending, and uneconomic amounts. A total balance is not a promise that every amount is eligible for the next proposal: see [spendable balance and legacy funds](#spendable-balance-and-legacy-funds) for the figure each funding source can send from. Bonsai funds are outside `amounts` and reported only with `bonsai: true`.

## Spendable balance and legacy funds

`amounts.total` counts every pool the account holds funds in, including pools a send cannot use. Each pool's `BalanceBuckets` splits its funds into `spendable`, `locked` (held by a pending payment), `changePendingConfirmation`, `pendingSpendability` and `uneconomic`. A balance is holdings, not one spendable number: what a payment can use depends on which `funding` source it names and, from NU8, on the recipient.

- **Policy funding** (`funding` omitted or `'policy'`, an ordinary v6 payment): the `spendable` amount of each pool your `transactionPolicy` spends from (`spendPools`); transparent funds count only with `transparent: 'allow-owned'`, and coinbase funds only by shielding them. The default policy spends Ironwood only, so there it is `amounts.ironwood.spendable`: Sapling and transparent funds are in `total` without being spendable by `send`.
- **Policy funding to a Sapling receiver from NU8**: [ZIP 219](https://zips.z.cash/zip-0219) lets Sapling outputs use only Sapling inputs (see [Sapling deposits after NU8](send-shield.md#sapling-deposits-after-nu8)), so only `amounts.sapling.spendable` counts, and only when `spendPools` includes Sapling.
- **`funding: 'ironwood'`** (a payment to a Bonsai receiver): `amounts.ironwood.spendable` alone, whatever the policy.
- **`funding: 'bonsai'`**: the account's discovered Bonsai coins. They are not in `amounts` or `amounts.total`; request them with `getBalance({ accountId, bonsai: true })`. `bonsai.coverage: 'incomplete'` (never synced, provisioning or rewound) or an absent `bonsai` means the amount is unknown, not zero.

These figures are alternatives, one per payment: never add them together. Each is an upper bound; proposal selection decides fees, eligibility and sufficient funds.

```ts
import type { TransactionPolicy, WalletBalance } from '@zcashlabs/zcash.js';

/** What one payment can use now, per funding source, in zatoshis. Not additive. */
export interface SpendableBySource {
  readonly policy: bigint; // funding omitted or 'policy'
  readonly policyToSaplingAfterNu8: bigint; // policy funding to a Sapling receiver, from NU8 (ZIP 219)
  readonly ironwood: bigint; // funding: 'ironwood'
  readonly bonsai: bigint | null; // funding: 'bonsai'; null = coverage unavailable, not zero
}

/** `null` when the balance itself is unavailable. */
export function spendableBySource(
  balance: WalletBalance, policy: Pick<TransactionPolicy, 'spendPools' | 'transparent'>,
): SpendableBySource | null {
  const { amounts } = balance;
  if (amounts === null) return null;
  let spendable = 0n;
  for (const pool of policy.spendPools) {
    if (pool !== 'transparent') spendable += amounts[pool].spendable;
    else if (policy.transparent === 'allow-owned') spendable += amounts.transparent.regular.spendable;
  }
  return {
    policy: spendable,
    policyToSaplingAfterNu8: policy.spendPools.includes('sapling') ? amounts.sapling.spendable : 0n,
    ironwood: amounts.ironwood.spendable,
    bonsai: balance.bonsai?.coverage === 'complete' ? balance.bonsai.spendable : null,
  };
}
```

`amounts.unsupportedLegacy` is `null` unless the account holds legacy Orchard funds, as a restored pre-Ironwood mnemonic usually does. Then it is `{ kind: 'legacyOrchard', balance }`, and those funds are part of `total`. This SDK can never spend them: no `spendPools` value names them, it has no legacy Orchard proving, and it has no migration. For every account, spending or view-only, their `balance.spendable` and `balance.locked` are 0 and the value is in `balance.pendingSpendability`; they are never in a send's spendable figure. Show the spendable figure as the amount to send from and, when `unsupportedLegacy` is not `null`, warn that part of the total cannot be sent from this wallet. History marks transactions that touched legacy Orchard with `HistoryEntry.unsupportedLegacy: 'legacyOrchard'`.

A view-only account spends nothing, so its pools report `spendable` and `locked` as 0
and that value under `pendingSpendability`.

## Read all history pages

```ts
import type { AccountRecord, HistoryEntry, WalletClient } from '@zcashlabs/zcash.js';

export async function history(wallet: WalletClient, account: AccountRecord) {
  const entries: HistoryEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await wallet.getHistory({
      accountId: account.id, limit: 200, ...(cursor ? { cursor } : {}),
    });
    entries.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return entries;
}
```

The default page size is 50; the maximum is 200. Cursors are opaque. If a changing database invalidates a cursor, restart the listing after `CURSOR_STALE` rather than editing the token.

`wallet.getTransaction({ txid })` reads a wallet-wide transaction. `listNotes({ accountId, pool })` and `listUtxos({ accountId })` inspect inventory; `spendState: 'unspent'` is an inventory filter, not a complete spendability check. Proposal selection applies the actual spending policy.
