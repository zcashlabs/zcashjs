# Payment operations and restart recovery

A payment is a recorded operation, potentially containing multiple transaction steps. The database retains its state, exact finalized bytes, and submission attempts. A `PendingPayment` is a handle for interacting with that recorded operation.

## Reopen and discover work

Reopen the same database with the same network/runtime configuration. Wallet opening reconciles recorded operations; your application does not need a separate file of operation IDs to discover them.

```ts
import type { PaymentState, WalletClient } from '@zcashlabs/zcash.js';

export async function discoverPayments(wallet: WalletClient) {
  const operations: PaymentState[] = [];
  let cursor: string | undefined;
  do {
    const page = await wallet.operations.list({ limit: 200, ...(cursor ? { cursor } : {}) });
    operations.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return { recovery: wallet.recovery, operations };
}

export async function resumePayment(wallet: WalletClient, operationId: string) {
  const pending = await wallet.operations.resume({ operationId });
  return pending.snapshot();
}
```

`resume` rehydrates behavior; it does not sign or broadcast. To continue an ordinary external-signing handoff after a reopen, `operations.artifact({ operationId })` returns the latest stored PCZT artifact (including every reply imported so far) for `pczt.export({ pczt })`; it fails `ROLE_PRECONDITION` when nothing was built. A PQ operation uses `operations.proposal({ operationId })` instead ([Bonsai payments](send-shield.md#bonsai-payments)). Inspect the snapshot before deciding whether to wait, request authorization, or explicitly broadcast retained bytes. An operation ID identifies recorded work, not permission to create a different transaction.

## Choose startup network behavior

| Policy | On open |
| --- | --- |
| `{ mode: 'offline' }` | Reconcile locally; no recovery network pass |
| `{ mode: 'online', timeoutMs: 15000 }` | Reconcile locally, then observe within a bounded pass |
| Online with `rebroadcast` | Additionally allow policy-limited retry of previously dispatched exact bytes |

Endpoint construction defaults to offline recovery. In component construction, omitting the policy selects online recovery with a 15-second deadline when `light` is present, otherwise offline. See the [wallet defaults](wallet-runtime.md#defaults). Online recovery needs a light client; rebroadcast additionally needs a broadcaster.

```ts
import type { RecoveryPolicy } from '@zcashlabs/zcash.js';

export const recovery: RecoveryPolicy = {
  mode: 'online',
  timeoutMs: 15_000,
  rebroadcast: {
    mode: 'previously-dispatched',
    maxAttempts: 2,
    minIntervalMs: 30_000,
  },
};
```

Retry eligibility is persisted per step and shown in `steps[].retry`: `automaticAttempts`, the adopted `maxAttempts`, and `nextEligibleAt` (ISO time, `null` before any start). A step whose `nextEligibleAt` is in the future, or whose attempts are used up, is deferred, not failed. The interval is measured from the persisted last start by the wall clock, so a step that became eligible while the wallet was closed is retried at open; within one session the monotonic clock must also have advanced by `minIntervalMs` since the step's last start. To reconsider deferred work later, after reconnecting from an offline open or once `nextEligibleAt` passes, call `wallet.operations.recover()`: the same bounded pass as at open (local reconciliation, one observation pass within `timeoutMs`, then policy-limited retry). The network steps run only under an online policy: with a configured offline policy, `recover()` stays local even after reconnecting. Concurrent calls share one pass; the returned report replaces nothing in `wallet.recovery`, which stays the startup summary.

```ts
import type { WalletClient } from '@zcashlabs/zcash.js';

export async function reconsiderRecovery(wallet: WalletClient) {
  const report = await wallet.operations.recover();
  return report.deferredOperations === 0 && report.lastError === null;
}
```

Automatic recovery does not grant first-dispatch consent, resume unfinished signing/proving, or turn an unbuilt proposal into a payment. "Previously dispatched" means an attempt the SDK completed after its broadcaster call. An attempt the process never completed, or that was aborted before the broadcaster call, is reconciled as `unknown` with `diagnosticCode: 'INTERRUPTED'`; that is not evidence of a dispatch, so neither open nor `recover()` retries it. Submit it explicitly with `wallet.broadcast({ operationId })` after review. This applies to PQ operations as well as ordinary ones. Local recovery failure rejects opening. A failed or incomplete network pass can leave a usable local wallet; inspect `wallet.recovery.lastError` and its deferred-operation count.

## Recover a signed Bonsai spend

For Bonsai → Bonsai and Bonsai → Ironwood, the wallet scan can be current while
the sender's Bonsai discovery still covers the previous block. Native admission
checks coverage against the indexed tip before recording an attempt. A lagging
index or a chain change during admission can also produce `SYNC_REQUIRED`.
The error alone doesn't identify which check failed.

On `wallet.send`, `wallet.broadcast` or `pending.broadcast`, passing
`bonsai: { accounts: [senderId], discovery: 'public' }` permits one public
discovery pass for that funding account on this call. This can reveal its
receivers to the light server. After a native `SYNC_REQUIRED` with confirmed
no commit on a ready, never-attempted step, the SDK refreshes ordinary sync,
discovers the sender, observes again and repeats native admission once with
fresh index reads. Only admitted stored bytes reach the broadcaster.
Prior sync consent, recipient consent and signing authority grant no such
permission. Omit this option for Ironwood funding. Startup recovery never
requests public discovery.

If admission still fails or discovery wasn't authorized, save `error.operationId`
and inspect `error.paymentState` privately. For a retained signed step, keep
the input reservations and recover as follows.

1. Reopen the same persistent wallet and network without a signer. Use offline
   startup recovery to avoid policy rebroadcast. Read
   `wallet.operations.get({ operationId })` and match the sender, route, txid
   and `exactBytesSha256` to the original step.
2. With permission, run
   `await wallet.sync({ bonsai: { accounts: [senderId], discovery: 'public' } })`.
   Check that the scan reached its target and the sender reports complete
   coverage. Stop if provisioning is needed or the index still lags.
3. Read the operation again. Require the same signed step, phase `ready`,
   unexpired at the synced tip, with no inclusion and `attempts.length === 0`.
   Call `await wallet.broadcast({ operationId })` once. A new tip may require
   fresh consent and another sync. If still stale, stop and inspect the journal.
4. Observe the original txid through confirmation. If any attempt exists,
   especially an interrupted or unknown one, reconcile and observe before
   deciding whether to submit again. Never loop on `send` or `broadcast`,
   create a replacement proposal, or sign again to recover this step.

## Unknown submission and cancellation

A source can accept a transaction while its response is lost. `unknown` is neither success nor rejection. Continue observing the recorded transaction or explicitly retry its retained bytes after reviewing state. Creating a fresh spend can produce a duplicate payment.

Independent source reads can briefly report a mined transaction ahead of their
latest-tip view. The wallet does not accept this as confirmation or absence.
Each observation makes at most three coherent-read attempts, spaced by 250 ms;
`events()` and `wait()` continue at the configured polling interval if the tip
still lags. The last coherent state is retained. Caller cancellation, wallet
closure and the `wait()` timeout remain effective; without a timeout, waiting
can continue until cancelled. Malformed evidence, source identity changes and
stable conflicting hashes still fail. No broadcast occurs in this polling path.

`operations.abandon({ operationId })` is the only cancellation. For an ordinary operation it retires an unbuilt proposal and releases its input locks. Once a signing artifact or finalized transaction exists, abandonment is admitted only for work that can never mine: work that has lapsed by the wallet's own synced tip (every step is mined or has passed its expiry plus the 1,000-block settlement window, and its input locks have expired), or an unsigned, never-sent PCZT whose target height is at or after the NU8 activation of the preset this wallet is upgrading to, which also needs `confirmNoExternalSignature: true` because a signature may exist elsewhere (without it the call fails `INVALID_ARGUMENT` with detail `CONFIRMATION_REQUIRED`). Any other retained ordinary work rejects with `ROLE_PRECONDITION`, and its inputs stay locked until the expiry described below. Abandoning keeps the stored PCZT, signed bytes and attempts as evidence. A PQ operation can be abandoned until it is signed (`ALREADY_SIGNED` after that); if its signing request was exported, an external signature may exist, so it also needs `confirmNoExternalSignature: true`.

`pending.events()` observes changing state. `pending.wait({ confirmations, timeoutMs, signal })` observes every required step. Aborting or timing out a wait does not cancel a transaction, erase its attempts, or release its locks.

Every `PaymentState` reports `lockExpiryHeight`, the height at which the wallet's input locks for the operation lapse. A step that was signed but never mined also keeps its inputs spent until the chain tip reaches that step's `expiry.height`. An operation whose signed bytes were never dispatched, for example after `send()` signed and then failed with `SYNC_REQUIRED`, can be shown as "funds locked until block N", where N is the larger of `lockExpiryHeight` and the step expiry heights. Alternatively, call `pending.broadcast()` after catching up to dispatch the same bytes.

Memory storage has no restart recovery. Copying or rolling back database files is outside the SDK's backup/restore API; there is no public database backup/restore method. A mnemonic recovers account authority and scan history, not a lost database's operation journal.


## Closed-wallet backup on Linux

The supported same-candidate procedure below copies an **offline** Node wallet.
First stop application admission and await `wallet.close()` in every owner. Keep
other processes stopped throughout backup/restore. Use the same SDK/runtime and
network configuration to reopen the snapshot. Do not copy an active database.

Choose a private parent directory for snapshots. On Linux, these commands create
a fresh destination and hold the SDK's existing ownership lock during copying:

```sh
wallet=/absolute/path/to/my-wallet
backup=$(mktemp -d /private/backup-parent/zcash-backup.XXXXXX) &&
flock -n "$wallet/owner.lock" cp -a -- "$wallet/." "$backup/"
```

Check the command succeeds before treating the snapshot as complete. A lock
failure means an owner is still active; do not bypass it. Preserve the **entire**
directory, file permissions and journal files. `mktemp` gives each attempt its
own directory; discard a failed partial snapshot instead of using it.

For restoration, stop all owners and retire the original wallet. Copy the backup
to another fresh private directory and configure that directory as the wallet
path. Do not run the original and restored copies concurrently or independently.

```sh
restored=$(mktemp -d /private/wallet-parent/zcash-restored.XXXXXX) &&
cp -a -- "$backup/." "$restored/"
```

Check this copy succeeds, then open `restored` with the original network and
runtime configuration and offline recovery. Inspect `wallet.recovery` and the
operation journal before reconnecting. A stale snapshot lacks later operations
and address exposures: reconcile these before creating any new payment. A
snapshot is not permission to replay payments or roll back known chain activity.

The regression check verifies ownership exclusion, account/address retention
and the next address after a same-candidate restore. It does **not** qualify
older database migrations, every payment-journal state, macOS/Windows, OPFS
export, or encrypted backup storage. Preserve recovery material separately;
this procedure does not add a secret vault.
