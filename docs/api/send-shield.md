# Send and shield funds

Before sending, fund and sync the account, then attach a ready signer (or pass one
explicitly). Endpoint-created wallets supply an Ironwood transaction policy,
Sapling parameters fetched on first use, and a submission route. On React Native there
are none to fetch on first use: pass `proving: nativeProving({ directory })`. The
default Ironwood-only policy never loads the Sapling parameters, so only a
`transactionPolicy` that sends from or to Sapling needs the files (about 51 MB), fetched
with `downloadProvingParameters` before its first Sapling send (see [React
Native](wallet-runtime.md#react-native)). For explicit component setup,
configure `transactionPolicy` and `broadcaster` yourself. See [Open a
wallet](wallet-runtime.md) for defaults and overrides.

## Send a payment

```ts
import { parseZec } from '@zcashlabs/zcash.js';
import type { AccountRecord, PendingPayment, WalletClient } from '@zcashlabs/zcash.js';

export async function sendPayment(
  wallet: WalletClient, account: AccountRecord, recipient: string, requestId: string,
) {
  const pending = await wallet.send({
    accountId: account.id,
    to: recipient,
    amount: parseZec('0.00125'),
    idempotencyKey: requestId,
  });
  return waitForConfirmation(wallet, pending);
}

async function waitForConfirmation(wallet: WalletClient, pending: PendingPayment) {
  const timeoutMs = 900_000;
  const stop = new AbortController();
  const signal = stop.signal;
  const watching = (async () => {
    for await (const _status of wallet.watchSync({ signal })) { /* Drain every status. */ }
    throw Error('Sync watcher ended before confirmation.');
  })();
  const waiting = pending.wait({ confirmations: 3, timeoutMs, signal });
  try {
    return await Promise.race([watching, waiting]);
  } finally {
    stop.abort();
    await Promise.allSettled([watching, waiting]);
  }
}
```

Assign a stable application request ID to one intended payment. Reuse that ID when recovering the same intent; generate a new ID only for a genuinely new payment. Conflicting reuse fails with `IDEMPOTENCY_CONFLICT`.

The helper above consumes `watchSync()` while waiting, then cancels and drains both tasks. `pending.wait()` owns the fifteen-minute deadline so a timeout preserves its operation ID and payment state. It follows the [tested testnet helper](https://github.com/zcashlabs/zcashjs/blob/main/examples/testnet/confirmation.js). `pending.wait()` alone observes payment state; it does not scan your wallet.

`send` plans, executes, and dispatches, then returns a `PendingPayment`. It does not mean the transaction is mined. `wait` returns confirmation for every required transaction step, or rejects with a timeout/error and any available payment state.

With a light client configured, explicit submission refreshes the wallet scan if
the observed chain tip has advanced during proving. It joins an existing scan
or starts one, then obtains fresh payment evidence before native submission
admission. This preserves the finalized transaction bytes; it does not rebuild,
re-sign, or retry a network submission. After three unsuccessful refreshes,
continued tip movement returns `SYNC_REQUIRED`; recover the same operation.
Any `SYNC_REQUIRED` from this refresh, including a scan that does not reach its
target, carries `operationId` and `paymentState` for the retained operation: its
steps already have a `txid`, and the refresh added no new submission attempt (earlier
attempts remain if this was an explicit retry). The transaction is signed
but was not submitted, and its inputs stay locked. Do not treat it as unsent or
create a replacement; sync, then call `wallet.broadcast({ operationId })`.
Automatic startup recovery does not initiate this scan refresh.

Keep `watchSync()` running and consume its statuses while waiting for confirmation.
Each observation attempts a coherent chain view up to three times. `events()` and
`wait()` keep polling when a mined transaction is temporarily ahead of the source’s
latest tip; other coherence failures return retryable `OBSERVATION_UNAVAILABLE`.
Stable inconsistent evidence remains `PROTOCOL_MISMATCH`. See
[observation and recovery](operations.md#unknown-submission-and-cancellation).

For interactive approval, use [reviewed proposals](proposals.md) so the user approves the exact proposal before execution.

## Bonsai payments

From NU8, post-quantum (v7) payments go through the same `propose`, `send`, `broadcast`,
`operations` and recovery as every other payment (#459). Nothing is inferred: an ordinary
payment stays an ordinary v6 payment unless you pass explicit `funding`.

| `funding` | Inputs | Recipients |
| --- | --- | --- |
| omitted or `'policy'` | the configured `transactionPolicy` (v6) | ordinary addresses |
| `'ironwood'` | the account's Ironwood notes | a Bonsai receiver, with `allowBonsaiRecipient: true` |
| `'bonsai'` | the account's discovered Bonsai coins | an Ironwood receiver; a Bonsai one with `allowBonsaiRecipient`; a legacy transparent one with `allowTransparentRecipient` |

The wallet's Rust engine resolves the receiver from the full address (an address with an
expiry is refused first), selects and reserves inputs, and records the operation in one
transaction. A missing consent fails `INVALID_ARGUMENT` with `detail`
`RECIPIENT_CONSENT_REQUIRED`; `funding: 'ironwood'` to an ordinary address fails
`UNSUPPORTED_POOL` with `detail` `UNSUPPORTED_ROUTE` (omit `funding` instead). PQ payments
have one recipient and no memo. The review shows the selected receiver and its visibility:
Bonsai and transparent receivers are publicly visible on chain.

### Ironwood → Bonsai → Ironwood

Bob issues a Bonsai-only address, Alice pays it from her Ironwood notes, and Bob discovers
the receipt and spends it back to an Ironwood address after reviewing the fee. Both
payments wait as the ordinary payment above does: `watchSync()` keeps the wallet scanning
while `wait()` counts confirmations from the wallet's own chain, under a deadline.

A Bonsai-funded spend pays a much higher fee than an ordinary payment (at least 250,000
zatoshis for a single Bonsai input on the current engine), so a receipt smaller than that
cannot be spent back at all. The example sends 1,000,000 zatoshis; check the fee in the
review before approving.

The quoted fee is the fee the signed transaction states: v7 transactions carry their fee
explicitly, and the engine prices them with the standard fee rule of its pinned
Zcash libraries, without a flat override. Zakura nodes (v1.10.0) accept transactions at a
lower minimum: 400 zatoshis per logical action with two grace actions, counting one action
per 800 bytes of each Bonsai input's signature data. So the quotes overpay relay and block
minimums rather than risk refusal:

| Route | Quoted fee | Zakura actions | Zakura minimum |
| --- | ---: | ---: | ---: |
| Ironwood → Bonsai, with change or sending the maximum | 20,000 | 4 | 1,600 |
| Bonsai → Bonsai, one input with change | 250,000 | 10 | 4,000 |
| Bonsai → Bonsai, two inputs, sending the maximum | 495,000 | 20 | 8,000 |
| Bonsai → Ironwood, one input | 260,000 | 12 | 4,800 |

`maxFee` bounds the quote: a limit below it fails `FEE_LIMIT_EXCEEDED`, and a limit equal
to it does not change it. The wallet does not check Bonsai dust or the transaction size
limit before signing, and it does not check that an externally signed Bonsai PCZT is in
canonical form; a node refuses such a transaction at submission.

The example retries transient failures during discovery and proposal creation with
the same idempotency key. It calls `send` once. If submission fails, inspect the
[retained operation](operations.md#recover-a-signed-bonsai-spend) before acting.

```ts
import { isZcashError } from '@zcashlabs/zcash.js';
import type { AccountRecord, MemorySigner, PendingPayment, PqProposal, WalletClient } from '@zcashlabs/zcash.js';

// Bob, a new account (`accounts.create` for a phrase just generated), issues a Bonsai-only
// address: it carries no Ironwood receiver. A restored account discovers first (see
// receive-addresses.md).
export async function bonsaiAddress(wallet: WalletClient, bob: AccountRecord, mnemonic: Uint8Array) {
  const issued = await wallet.addresses.bonsai({ accountId: bob.id, mnemonic, pqOnly: true });
  if (issued.reused) throw Error('no fresh Bonsai key: this address is linkable to an earlier one');
  return issued.address;
}

// Alice pays Bob's Bonsai-only address from her Ironwood notes. Her memory signer signs
// in Rust; the request, which carries her full viewing key, never leaves the wallet.
export async function payBonsai(
  wallet: WalletClient, alice: AccountRecord, signer: MemorySigner, bobBonsai: string, invoiceId: string,
) {
  const resync = async () => { await wallet.sync(); };
  const proposal = await again(resync, () => wallet.propose({
    accountId: alice.id, to: bobBonsai, amount: 1_000_000n,
    funding: 'ironwood', allowBonsaiRecipient: true, idempotencyKey: invoiceId,
  }));
  console.log(`${proposal.recipient.receiver} (${proposal.recipient.visibility}): `
    + `${proposal.recipientValue}, fee ${proposal.totalFee}`);
  const pending = await wallet.send({ proposal, signer });
  return confirmed(wallet, pending);
}

// Bob discovers the receipt (an explicit, per-account public index query), reviews the
// spend back to an Ironwood address, and signs it with his phrase, used for this call only.
export async function spendBack(
  wallet: WalletClient, bob: AccountRecord, ironwood: string, mnemonic: Uint8Array, requestId: string,
  approve: (proposal: PqProposal) => Promise<boolean>,
) {
  // Bonsai-funded submission re-checks discovery at the light server's tip.
  const rediscover = async () => { await discover(wallet, bob); };
  await again(rediscover, () => discover(wallet, bob));
  const proposal = await again(rediscover, () => wallet.propose({
    accountId: bob.id, to: ironwood, amount: 'max', funding: 'bonsai', idempotencyKey: requestId,
  }));
  // `recipientValue` is what arrives: the Bonsai balance minus `totalFee`.
  if (!await approve(proposal)) {
    await wallet.operations.abandon({ operationId: proposal.operationId });
    return null;
  }
  const pending = await wallet.send({
    proposal, bonsaiSigner: { mnemonic },
    bonsai: { accounts: [bob.id], discovery: 'public' },
  });
  const done = await confirmed(wallet, pending);
  // Rediscovery records the spend: Bob's Bonsai balance is now zero.
  return { done, proposal, bonsai: await again(rediscover, () => discover(wallet, bob)) };
}

async function discover(wallet: WalletClient, bob: AccountRecord) {
  const status = await wallet.sync({ bonsai: { accounts: [bob.id], discovery: 'public' } });
  const coverage = status.bonsai?.find(entry => entry.accountId === bob.id);
  if (coverage?.status !== 'complete') throw Error('provision Bonsai keys with bonsai.provision first');
  return coverage.balance;
}

function transient(error: unknown) {
  return isZcashError(error) && (error.retryable || error.recovery === 'sync');
}

// Repeats one step after a transient failure, syncing first when the error asks for it.
async function again<T>(resync: () => Promise<void>, step: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (!transient(error) || attempt === 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 1_000 * attempt));
      if (isZcashError(error) && error.recovery === 'sync') await resync().catch(() => {});
    }
  }
}

// The waitForConfirmation helper above, repeated so this block stands alone; a transient
// scan failure restarts the watcher instead of ending the wait.
async function confirmed(wallet: WalletClient, pending: PendingPayment) {
  const timeoutMs = 900_000;
  const stop = new AbortController();
  const signal = stop.signal;
  const watching = (async () => {
    for (;;) {
      try {
        for await (const _status of wallet.watchSync({ signal })) { /* Drain every status. */ }
        throw Error('Sync watcher ended before confirmation.');
      } catch (error) {
        if (signal.aborted || !transient(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, 1_000));
      }
    }
  })();
  const waiting = pending.wait({ confirmations: 3, timeoutMs, signal });
  try {
    return await Promise.race([watching, waiting]);
  } finally {
    stop.abort();
    await Promise.allSettled([watching, waiting]);
  }
}
```

`send` signs only an unsigned operation, once, and never re-signs. Ironwood funding needs a
[memory signer](accounts-signers.md) (passed or attached); any other signer fails
`METHOD_NOT_SUPPORTED` with `detail` `EXTERNAL_SIGNING_UNSUPPORTED` before anything is
disclosed. Bonsai funding signs with `bonsaiSigner`, or externally:

```ts
import type { PqProposal, WalletClient } from '@zcashlabs/zcash.js';

export async function signElsewhere(
  wallet: WalletClient, proposal: PqProposal, signer: (pczt: Uint8Array) => Promise<Uint8Array>,
) {
  // The exposure is recorded before the request is returned.
  const request = await wallet.pczt.export({ proposal });
  await wallet.pczt.import({ operationId: proposal.operationId, bytes: await signer(request.bytes), kind: 'pq' });
  return wallet.broadcast({ operationId: proposal.operationId });
}
```

Export, signing and import are bound to the reviewed proposal (`proposalId` and
`reviewCommitment`): a request or reply for another review fails `PCZT_ASSOCIATION_MISMATCH`.
Import accepts only a PCZT v3 reply that combines with the request the wallet saved;
replaying the same reply returns the stored result. Submission uses the shared journal:
the attempt is recorded before any byte leaves the wallet, the engine re-checks discovery
and funding against the light server's index (which must report `pqTransparentSupport`),
and only the exact stored bytes are sent. A configured `rebroadcast` [recovery policy](operations.md#choose-startup-network-behavior) can resend those same bytes for a previously dispatched PQ step, never for an `INTERRUPTED` attempt. `operations.list`, `get`, `resume`, `wait` and
startup recovery show PQ operations with a `pq` field (route, funding, exposure).

`operations.abandon({ operationId })` cancels an unsigned PQ operation and releases its
reservation. A request that was exported (or predates this version) may already carry an
external signature, so it also needs `confirmNoExternalSignature: true` (else
`INVALID_ARGUMENT`, `detail` `CONFIRMATION_REQUIRED`). A signed payment fails
`ALREADY_SIGNED`. Separately, a Bonsai-funded operation whose funding
transaction the wallet lacks fails `SYNC_REQUIRED` with `detail` `FUNDING_EVIDENCE_REQUIRED`:
run Bonsai discovery again.

After a reopen, `operations.list` shows the operation (its `pq` field) and
`operations.proposal({ operationId })` rebuilds its `PqProposal` from the wallet's committed
review, ready for `send({ proposal })`; no idempotency key or app-saved copy is needed. An
operation with no reviewed proposal (restricted, or from an earlier version) fails
`ROLE_PRECONDITION`: it can never be authorized. If it is still unsigned, it can only be
cancelled. A payment an earlier version already signed is shown with its `txid` and keeps its
explicit broadcast path (cancelling it fails `ALREADY_SIGNED`): `wallet.broadcast({ operationId })`
for its operation id, or `wallet.bonsai.broadcast({ paymentId })` for its legacy payment UUID.
Both submit the same stored bytes through the shared journal.

Bonsai value is opt-in and never part of the ordinary totals. `getBalance({ accountId,
bonsai: true })` adds `bonsai`: the stored Bonsai balance with `coverage: 'complete'`, or
`coverage: 'incomplete'` when no discovery has completed at the current state. It is never
reported as zero, and it is not added to `amounts.total` or any pool in `amounts`: add it
yourself if your app shows one total. Without `bonsai: true` the result is unchanged.

`getHistory({ accountId, bonsai: true })` adds `bonsai` to the first page (no `cursor`): the
same coverage, and per transaction the Bonsai value `received` and `spent`, with `pool:
'bonsai'`. `items` and their amounts never include Bonsai value, so nothing is counted twice;
a transaction in both lists (an Ironwood payment to your own Bonsai address, or a Bonsai
spend with Ironwood change) is marked `inOrdinaryHistory`. A spend-only entry has
`minedHeight: null`, since discovery records which transaction spent a coin but not where.
`bonsai.sent` lists the account's post-quantum payments from the wallet's journal (newest
first, at most 1000 operations; `sentTruncated` says when there were more): operation id,
txid, phase, route, funding, the reviewed recipient, value and fee. A mined height and the
confirmed value are not recorded for PQ payments: use `operations.get` for inclusion.

### Compatibility: `wallet.bonsai`

`wallet.bonsai.propose`, `sign`, `exportPczt`, `importPczt`, `cancel` and `broadcast` are
deprecated and kept as a thin shim over the operations above. `propose` creates a
Bonsai-funded operation with the consent it always implied (Bonsai and transparent
receivers), exports its request, and returns the operation id as `paymentId`; the other
methods act on that operation (`broadcast` uses the shared journal). `cancel` releases an
exported request only with `confirmNoExternalSignature: true`, as `operations.abandon`
does (else `INVALID_ARGUMENT`, detail `CONFIRMATION_REQUIRED`); every `propose` here
exports its request, and a legacy payment the wallet associated with an operation counts as
possibly exported. An unexported draft cancels without it. A legacy payment UUID from an earlier version keeps the old commands, except
`broadcast`: once the wallet has associated that payment with an operation, it submits
through the shared journal too. Unknown
operation ids fail `OPERATION_NOT_FOUND` rather than `NOT_FOUND`, and for an operation id `sign`
no longer fetches the `funding` transactions (the wallet retains them); a legacy payment UUID
still fetches them over the light client. `wallet.bonsai.sync` and
`read` are unchanged; prefer `sync({ bonsai })` and `getBalance({ bonsai: true })`.
`addresses.bonsai` is unchanged.

Errors: `BONSAI_SEND_REQUIRED` (an ordinary proposal to a Bonsai-only recipient),
`UNSUPPORTED_POOL`, `INVALID_ARGUMENT`, `ALREADY_SIGNED`, `SIGNER_MISMATCH`,
`CHANGE_UNAVAILABLE`, `INVALID_PCZT`, `UNSUPPORTED_VERSION`, `INSUFFICIENT_FUNDS`,
`TRANSACTION_EXPIRED`, `SYNC_REQUIRED`, `METHOD_NOT_SUPPORTED`, `ROLE_PRECONDITION` and
`SUBMISSION_REJECTED`. See [Errors](errors-lifecycle.md).

## Shield transparent funds

Open the wallet with an explicit policy that admits owned transparent inputs.
This keeps shielded spending and change in Ironwood, matching the receive example:

```ts
import { createWalletClient, parseZec } from '@zcashlabs/zcash.js';
import type { WalletStorage } from '@zcashlabs/zcash.js';

export function openForShielding(endpoint: string, storage: WalletStorage) {
  return createWalletClient(endpoint, {
    network: 'testnet', storage,
    transactionPolicy: {
      spendPools: ['transparent', 'ironwood'], transparent: 'allow-owned', changePool: 'ironwood',
      feeRule: 'zip317-standard',
      confirmations: { trusted: 3, untrusted: 3, allowZeroConfirmationShielding: false },
      expiry: { kind: 'offset', blocks: 80 }, lockExpiryBlocks: 20,
      shieldingThreshold: parseZec('0.0001'),
      freshness: { mode: 'require-synced', maxLagBlocks: 0 },
    },
  });
}
```

Import or create the account, attach its signer, and fund an address issued with
`request: { format: 'transparent' }`. Sync before calling `shield` below, and close
the wallet when finished. The ordinary default policy disallows transparent
inputs and cannot be used for this recipe.

```ts
import { parseZec } from '@zcashlabs/zcash.js';
import type { AccountRecord, WalletClient } from '@zcashlabs/zcash.js';

export async function shield(wallet: WalletClient, account: AccountRecord, requestId: string) {
  const pending = await wallet.shield({
    accountId: account.id,
    toPool: 'ironwood',
    threshold: parseZec('0.001'),
    idempotencyKey: requestId,
  });
  return pending.snapshot();
}
```

Shielding selects eligible owned transparent funds under your policy. It can fail with `NOTHING_TO_SHIELD`; do not turn that into a successful zero-value payment. Policy and destination pools must match the capabilities of your network/runtime.

## Sapling deposits after NU8

From NU8 activation, [ZIP 219](https://zips.z.cash/zip-0219) closes the Sapling pool to
deposits: in every transaction, Sapling outputs may not exceed Sapling inputs. A proposal
whose target height is at or after NU8 fails with `UNSUPPORTED_POOL` before any
transaction is built if it would move value into Sapling. That covers
`changePool: 'sapling'` change funded from Ironwood or transparent inputs, `shield` with
`toPool: 'sapling'`, and payments to Sapling receivers funded from Ironwood or transparent
funds. Sapling-to-Sapling transfers (including Sapling change from Sapling inputs) and
withdrawals out of Sapling stay allowed. The default Ironwood-only policy is unaffected.
Before NU8, behavior is unchanged.

## If a send is interrupted

An abort stops local waiting where possible; it cannot undo a committed transaction or a network submission. Inspect `error.operationId` and `error.paymentState`, then use [operations and recovery](operations.md). Do not create a replacement payment merely because the first call timed out.
