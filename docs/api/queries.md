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

- **Policy funding** (`funding` omitted or `'policy'`, an ordinary v6 payment) uses only pools your `transactionPolicy` spends from (`spendPools`). From NU8, one payment is funded either from Sapling alone or from the other permitted funds, never both:
  - **Sapling-only**: `amounts.sapling.spendable`, when `spendPools` includes Sapling. This is also the only funding a payment to a Sapling receiver can use ([ZIP 219](https://zips.z.cash/zip-0219); see [Sapling deposits after NU8](send-shield.md#sapling-deposits-after-nu8)).
  - **Ironwood and transparent**: `amounts.ironwood.spendable` when `spendPools` includes Ironwood, plus `amounts.transparent.regular.spendable` when it includes transparent and `transparent: 'allow-owned'`. Coinbase funds never count; spend them by shielding.

  The default policy spends Ironwood only, so there it is `amounts.ironwood.spendable`: Sapling and transparent funds are in `total` without being spendable by `send`. Before NU8 (for example a network whose NU8 height is `null`) the backend may combine the permitted pools in one payment, so the two figures add up; from NU8 they do not.
- **`funding: 'ironwood'`** (a payment to a Bonsai receiver): `amounts.ironwood.spendable` alone, whatever the policy.
- **`funding: 'bonsai'`**: the account's discovered Bonsai coins. They are not in `amounts` or `amounts.total`; request them with `getBalance({ accountId, bonsai: true })`. `bonsai.coverage: 'incomplete'` (never synced, provisioning or rewound) or an absent `bonsai` means the amount is unknown, not zero.

These figures are alternatives, one per payment: never add them together. The largest ordinary payment after NU8 is the larger of the two policy figures. Each is an upper bound; proposal selection decides fees, eligibility and sufficient funds. `amounts.total` excludes uneconomic value (notes worth less than their spend fee); `amounts.observedTotal` includes it.

```ts
import type { TransactionPolicy, WalletBalance } from '@zcashlabs/zcash.js';

/** What one payment can use now, per funding source, in zatoshis. Alternatives: never add them. */
export interface SpendableBySource {
  readonly policySapling: bigint; // policy funding from Sapling alone; the only option for a Sapling receiver
  readonly policyIronwoodTransparent: bigint; // policy funding from Ironwood + regular transparent
  readonly ironwood: bigint; // funding: 'ironwood'
  readonly bonsai: bigint | null; // funding: 'bonsai'; null = coverage unavailable, not zero
}

/** From NU8. `null` when the balance itself is unavailable. */
export function spendableBySource(
  balance: WalletBalance, policy: Pick<TransactionPolicy, 'spendPools' | 'transparent'>,
): SpendableBySource | null {
  const { amounts } = balance;
  if (amounts === null) return null;
  const pools = policy.spendPools;
  const transparent = pools.includes('transparent') && policy.transparent === 'allow-owned'
    ? amounts.transparent.regular.spendable : 0n;
  return {
    policySapling: pools.includes('sapling') ? amounts.sapling.spendable : 0n,
    policyIronwoodTransparent: (pools.includes('ironwood') ? amounts.ironwood.spendable : 0n) + transparent,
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

`getHistory({ accountId, bonsai: true })` adds a `bonsai` section to the first page only (no `cursor`); it reads stored data and never starts Bonsai discovery. `bonsai.sent` lists the account's post-quantum payments from the payment journal, newest first. It reads the newest 1000 journal operations, ordinary and PQ alike, so no PQ payment newer than one it lists is left out; when more than 1000 newer ordinary operations exist, the list can still miss older PQ payments, or all of them. `sentTruncated: true` is conservative: it means reading stopped at the bound, possibly just before the account's oldest operation, and `operations.list` pages the whole journal. Each call is local only: up to five journal pages, one stored read per journal operation, and one local transaction lookup per sent or Bonsai transaction that is not on the first ordinary page. `inOrdinaryHistory` (on `bonsai.sent` and `bonsai.items`) is true when the transaction appears in the account's ordinary history on any page, not just the first, so never add its amounts to `items` again.

`wallet.getTransaction({ txid })` reads a wallet-wide transaction. `listNotes({ accountId, pool })` and `listUtxos({ accountId })` inspect inventory; `spendState: 'unspent'` is an inventory filter, not a complete spendability check. Proposal selection applies the actual spending policy.
