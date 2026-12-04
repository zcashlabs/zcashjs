# Synchronize a wallet

Sync downloads and scans data for the wallet's accounts. It is explicit: opening a wallet or consuming a light-client stream does not start a general scan.

```ts
import type { WalletClient } from '@zcashlabs/zcash.js';

export async function syncWallet(wallet: WalletClient, signal: AbortSignal) {
  const status = await wallet.sync({ signal });
  if (!status.targetReached) return { ready: false, status };
  return { ready: true, status };
}
```

Without a target, the wallet captures a finite target from its light source. You can pass `{ target: { height, hash } }` for a specific chain point. Check `targetReached` before treating a scan as complete. Cancellation can return a stopped status; a resolved promise alone is not a completion claim.

If the source changes a pinned chain point mid-run, sync revalidates the chain and
replans, with at most three source-view attempts. An automatic target may be
recaptured; an explicit target is never replaced. Continued source movement
returns retryable `SYNC_REQUIRED`. Invalid blocks and unexplained native protocol
rejections remain errors; they are not blindly retried.

## Follow scan progress

```ts
import type { SyncStatus, WalletClient } from '@zcashlabs/zcash.js';

export async function followSync(
  wallet: WalletClient, signal: AbortSignal, render: (status: SyncStatus) => void,
) {
  for await (const status of wallet.watchSync({ signal })) {
    render(status);
    if (status.targetReached) break;
  }
}
```

For a progress bar or an estimate of the time left, use `status.workEstimate`. It counts the
scan's work in note commitments, the unit that costs scanning time: `completed` of `total`
(both `bigint`) Sapling and Orchard commitments between the accounts' birthdays and the
wallet's tip, so `Number(completed) / Number(total)` is the fraction done. Ironwood
outputs are not counted (`scope: 'backend-sapling-orchard-only'`). It is `null` while the
wallet cannot measure the work, such as before its first sync or with no accounts.
`scan.fullyScannedHeight` can stay
`null` for a long restore, since it only moves once every block from the birthday up is
scanned, so it is not a progress measure.

`watchSync` starts lazily on the first read. Subscribers share background sync; keep consuming to avoid buffer overflow. Returning the last subscriber stops its background watcher. It does not cancel a separately started finite `sync()` operation.

Unspent-address enhancement requires an inventory tied to the scanned tip. If
the source advances beyond the captured target, or changes while the inventory
is read, that request stays pending for a later scan. A finite sync can therefore
reach its captured target with actionable enhancement still outstanding.
`watchSync()` scans newer tips and revisits those requests on later polls.
Standing unspent-address requests that native reissues after every answer are
answered at most once per target block by the watcher, so unconfirmed transparent
receipts surface with the next block rather than the next poll.
Explicit historical targets are never advanced just to satisfy enhancement.

You can consume `watchSync()` while awaiting a payment's `wait()`. Payment
observations can invalidate a native scan revision; sync discards the stale plan
and revalidates/replans, with at most three attempts per source-view pass.
Continued contention surfaces `CURSOR_STALE`. No stale plan is accepted, and an
unknown native write completion is not replayed. Payment waiting alone does not
start scanning.

`getSyncStatus()` reads local status without starting network work. Use `scan.fullyScannedHeight`, `scan.scanComplete`, and enhancement progress rather than treating `maxScannedHeight` as complete coverage. A source error, reorganization, or unresolved transaction enhancement can leave useful partial progress.

Only one finite sync runs at a time. A `sync()` without a target while another pass runs (a `watchSync` pass, say) joins that pass. A `sync({ target })` cannot share another pass: it waits for the running pass to settle, whatever its outcome, and then runs its own pass to `target`. Its `signal`, or closing the wallet, ends that wait with `ABORTED` without starting the pass. For a UI, keep a controller for the active task, cancel it when the user leaves, and close any iterator you create manually.

## Reorganizations and rollbacks

A sync rewinds on its own when a block it holds no longer matches the source: the
next block on a reorganized chain produces that mismatch. A source whose tip is
merely *lower* than the wallet's is not treated as a rollback, because a lagging
server (common behind load balancers) looks the same, and rewinding then would
discard valid blocks. Until the next block arrives after a real rollback, the
wallet can count one confirmation too many.

When you know a rollback happened (a test harness rolled the chain back, or your
own node did), rewind the wallet explicitly:

```ts
import type { LightClient, WalletClient } from '@zcashlabs/zcash.js';

export async function afterRollback(wallet: WalletClient, light: LightClient) {
  const tip = await light.getTip();
  await wallet.rewind({ height: tip.height }); // discards the wallet's blocks above it
  return wallet.sync();
}
```

`rewind` uses the wallet's own block at `height`, fails with a retryable
`STORAGE_BUSY` while a sync runs, and with `RECOVERY_REQUIRED` when the wallet
holds no block at that height.
