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
steps already have a `txid` and no submission `attempts`. The transaction is signed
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

From NU8, coins received at a [Bonsai address](receive-addresses.md#bonsai-post-quantum-transparent-addresses)
(ZIP 333 post-quantum transparent) are spent with `wallet.bonsai`, not `propose`. A
recipient that accepts only Bonsai payments makes `propose` fail with
`BONSAI_SEND_REQUIRED`. Run `wallet.bonsai.sync` first: a payment spends coins at the tip
discovery last completed, and a stale tip fails `SYNC_REQUIRED`.

`wallet.bonsai.propose` selects coins, reserves them and saves a PCZT v3 signing request.
`to` may be a Bonsai address, a transparent address, or a unified address with an Ironwood
receiver (including the account's own): an Ironwood recipient is paid in the Ironwood pool,
encrypted to the account's outgoing viewing key. A recipient whose only shielded receiver is
Sapling fails `UNSUPPORTED_POOL`. Coins are spendable under the wallet's `confirmations`
policy, as for `getBalance` and `propose`. A PQ signer signs only the Bonsai inputs: for an
Ironwood recipient the SDK finalizes and proves the Ironwood bundle itself when `sign` or
`importPczt` stores the reply, which takes a few seconds the first time (the proving key is
built once per process).
`sign` signs that saved request (never a caller-supplied one) with the account's phrase,
used for this call only, then verifies and stores the signed payment. The SDK fetches the
`funding` transactions over the wallet's light client.

```ts
import type { AccountRecord, WalletClient } from '@zcashlabs/zcash.js';

export async function sendBonsai(
  wallet: WalletClient, account: AccountRecord, to: string, amount: bigint, mnemonic: Uint8Array,
) {
  const payment = await wallet.bonsai.propose({ accountId: account.id, to, amount });
  console.log(`send ${payment.recipientValue}, fee ${payment.fee}, change ${payment.changeValue}`);
  try {
    return await wallet.bonsai.sign({ paymentId: payment.paymentId, funding: payment.funding, mnemonic });
  } catch (error) {
    // An unsigned payment keeps its coins reserved until cancelled.
    await wallet.bonsai.cancel({ paymentId: payment.paymentId });
    throw error;
  }
}

// An external signer gets the saved request and returns its signed PCZT v3.
export async function signElsewhere(
  wallet: WalletClient, paymentId: string, signer: (pczt: Uint8Array) => Promise<Uint8Array>,
) {
  const { pczt, funding } = await wallet.bonsai.exportPczt({ paymentId });
  return wallet.bonsai.importPczt({ paymentId, pczt: await signer(pczt), funding });
}
```

`importPczt` accepts only a reply that combines with the payment this wallet saved: a PCZT
of another version fails `UNSUPPORTED_VERSION` (v2 and v4 are other formats), and one built
for another wallet or chain, or altered, fails `NETWORK_MISMATCH` before anything is stored.

`wallet.bonsai.broadcast({ paymentId })` submits a signed payment. Before anything is
sent, upstream checks the account's discovery and the payment's funding against the light
server's current block (the server must report `pqTransparentSupport`); only then are the
exact stored signed bytes passed to `broadcastTransaction` on the configured `broadcaster`,
or the light client. It resolves with `outcome` `acknowledged` or `unknown`; a rejection
fails `SUBMISSION_REJECTED`. The SDK does not re-submit on its own: after a transport
failure or an `unknown` outcome, call `broadcast` again, which submits the same bytes (a
mined copy also passes the checks).

```ts
import type { WalletClient } from '@zcashlabs/zcash.js';

export async function submitBonsai(wallet: WalletClient, paymentId: string) {
  const { txid, outcome } = await wallet.bonsai.broadcast({ paymentId });
  console.log(`${txid}: ${outcome}`);
}
```

Errors: `BONSAI_SEND_REQUIRED`, `UNSUPPORTED_POOL` (a Sapling-only recipient),
`NOT_FOUND` (unknown payment), `ALREADY_SIGNED`,
`INPUT_UNAVAILABLE` (an input is spent, immature or held: sync and propose again),
`SIGNATURE_INVALID`, `SIGNER_MISMATCH` (the phrase or signer owns none of the inputs),
`CHANGE_UNAVAILABLE` (no change key: provision with `addresses.bonsai`, or send `'max'`),
`INVALID_PCZT`, `UNSUPPORTED_VERSION`, `NOT_FINALIZED`, `INSUFFICIENT_FUNDS`,
`SYNC_REQUIRED` (the server's block or the account changed: sync and broadcast again),
`METHOD_NOT_SUPPORTED` and `SUBMISSION_REJECTED`. See [Errors](errors-lifecycle.md).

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
