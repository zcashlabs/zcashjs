# Errors, cancellation, and cleanup

SDK failures are structured errors. Use `isZcashError` to distinguish them from application errors and inspect the error code and any retained payment state.

```ts
import { isZcashError } from '@zcashlabs/zcash.js';

export async function attempt<T>(work: () => Promise<T>) {
  try {
    return { ok: true as const, value: await work() };
  } catch (error) {
    if (!isZcashError(error)) throw error;
    return {
      ok: false as const,
      code: error.code,
      recovery: error.recovery,
      operationId: error.operationId,
      paymentState: error.paymentState,
    };
  }
}
```

These returned details belong in the application's private UI/state, not generic telemetry. `retryable` is not permission to repeat an entire payment workflow.

| Code | Typical response |
| --- | --- |
| `INVALID_ARGUMENT` | Correct the supplied value or option |
| `NETWORK_MISMATCH` | Check network, endpoint, and runtime configuration |
| `METHOD_NOT_SUPPORTED` | Use a server/backend that implements the requested method |
| `SYNC_REQUIRED` | Revalidate/sync; if a finalized payment exists, recover that same operation rather than creating a replacement |
| `STALE_PROPOSAL` | Obtain a fresh proposal for review after resolving the retained intent |
| `SIGNER_REQUIRED` | Attach or supply an appropriate signer |
| `PROVING_MATERIAL_REQUIRED` | Configure matching local proof assets |
| `STORAGE_BUSY` | Another connection or owner holds a lock for a moment: retry (`retryable`). If it persists, release the other owner |
| `TRANSPORT_ERROR` | A server or network outage: retry (`retryable` when it comes from the wallet engine); check the endpoint if it persists |
| `ACCOUNT_BUSY` | Let the account's unresolved payment complete, or abandon it, then remove the account |
| `RESOURCE_LIMIT` | Reduce concurrent work or adjust the relevant configured budget |
| `CURSOR_STALE` | For pagination, restart from its first page; during sync, retry a fresh sync after reducing concurrent mutations |
| `OBSERVATION_UNAVAILABLE` | Follow the recovery action; finite calls may exhaust coherent-read retries. Wallet payment events/wait keep polling through narrowly classified tip lag until cancellation or timeout |
| `ABORTED`, `TIMEOUT` | Inspect progress and retained payment state before retrying |
| `RECOVERY_REQUIRED` | Inspect recorded state and the indicated recovery action |

Setup failures identify endpoint requirements, transport policy fields, supported
network presets, and canonical custom-network parameter requirements. Messages
contain fixed SDK guidance, not supplied URLs, credentials, or secret values.
Branch on `code`; message wording is diagnostic text, not a stable API.

Where one public code groups several causes, `detail` carries the runtime's own tag:
for example `SCAN_FAILED` or `CHAIN_MISMATCH` under `PROTOCOL_MISMATCH`, or `SIGNAL_PROXY`
under `INVALID_ARGUMENT` for an `AbortSignal` wrapped in a `Proxy` on Node. It is a fixed
vocabulary, never server or file text. Use it for diagnostics and support, and keep
branching on `code`.

A gRPC-Web request that a native gRPC server answers (a standard lightwalletd such as
`testnet.zec.rocks`) fails with `PROTOCOL_MISMATCH` and `detail: 'NATIVE_GRPC_ENDPOINT'`.
Point that transport at a gRPC-Web endpoint or proxy instead; on React Native, omit
`transportOptions.fetch` to use native gRPC. A native gRPC request that a gRPC-Web-only
server answers fails with `detail: 'GRPC_WEB_ENDPOINT'`.

`STORAGE_BUSY` is `retryable` with recovery `none`: another connection holds a lock for a
moment, so retry the call; there is nothing to reopen. Building a transaction reports
`INSUFFICIENT_FUNDS`, `SYNC_REQUIRED` (scan first) or `STALE_PROPOSAL` (a note changed;
review a new proposal) for those causes, and `ROLE_PRECONDITION` only when the
operation's state does not allow the step.

Viewing/address messages explain authority, receiver, consensus and search-limit
failures. Some causes share a code: check the alternatives named in the message.

Known wallet, PCZT and startup failures also provide fixed diagnostic guidance.
A specific code does not guarantee the wallet remains open: follow `recovery`
and inspect retained operation state. Node, gRPC-Web and React Native use `ABORTED`, `TIMEOUT`
and `RESOURCE_LIMIT` for server cancellation, deadline and resource exhaustion.

`STORAGE_QUOTA` identifies capacity failures recognized during storage acquisition;
later native database writes may report `STORAGE_ERROR` instead.
On React Native, opening a wallet in an existing directory that is a symlink, belongs to
another user, or is open to group or other users (any of the mode bits `0o077`, such as a
`0755` directory created by `NSFileManager` or `expo-file-system`) fails with
`STORAGE_ERROR` and `detail: 'STORAGE_DIRECTORY_UNSAFE'`. Pass a path that does not exist
yet so the SDK creates it with mode `0700`, or restrict the directory to its owner first
(see [Platforms](platforms.md#storage-directories-file-protection-and-background-work)).
Opening a damaged wallet file (truncated, overwritten, or not a database) fails
closed with `STORAGE_ERROR`: the file is left unchanged, and the fix is to restore it
from a backup or rebuild the wallet from its seed. `MIGRATION_REQUIRED` means only that
an intact wallet was written by a newer schema.
`accounts.remove` reports `ACCOUNT_BUSY` while a payment for the account is neither
complete (every step mined) nor abandoned.
`INVALID_AUTHORIZATION` and `REVIEW_MISMATCH` remain reserved for
compatibility and are not currently emitted by the bundled runtime.


## Recovery actions

Every error carries `recovery`, the next step the SDK expects. Its values:

| `recovery` | What to do |
| --- | --- |
| `correct-input` | Fix the argument or option the call names, then call again. |
| `configure` | Change configuration: the endpoint, proving parameters, or a limit or budget (`RESOURCE_LIMIT`). |
| `sync` | Sync the wallet, then repeat the call. |
| `reattach-signer` | Attach or supply the signer the account needs, or retry after the signer refused or answered wrongly. |
| `review-new-proposal` | The proposal is stale: make a new one and have the user review it. |
| `resume-operation` | Continue the same payment with `operations.resume({ operationId })`; do not start a new one. |
| `reconcile-exact-bytes` | Find out whether the exact signed transaction reached the chain before doing anything else; never sign a replacement. Reserved: the bundled runtime does not report it yet. |
| `reopen` | The wallet is unusable: open it again with `createWalletClient`. |
| `restore` | The wallet's data cannot be used: restore it from a backup, or recover the account from its seed. Reserved: the bundled runtime does not report it yet. |
| `none` | Nothing to recover. The call was cancelled (`ABORTED`), the wallet is closed (`CLOSED`), or the failure is transient: retry when `retryable` is `true` (`STORAGE_BUSY`, `TRANSPORT_ERROR`). |

`recovery` is `reopen` when the wallet has been invalidated: the failing call ends it,
calls already queued behind it fail with `WORKER_CRASHED` (also `reopen`), and later
calls fail with `CLOSED`. Storage failures (`STORAGE_ERROR`, `MIGRATION_REQUIRED`) also
ask for `reopen`. Open the wallet again with the same storage; if the reopen reports
`STORAGE_BUSY`, the old runtime is still releasing the directory, so retry. A write the
failing call had started may or may not have committed: after reopening, check
`wallet.operations` before repeating a payment step.

### Native panics on React Native

The native core catches a Rust panic in a wallet call instead of letting it end the app,
and reports a fixed code, never the panic's text. The call fails with
`RUNTIME_UNAVAILABLE`, stage `runtime`, recovery `reopen`, and the wallet is invalidated:
its native runtime is discarded, so other calls on it fail as above, and the app opens
the wallet again. The rest of the app, and other wallets, keep running. A panic is a bug
in zcash.js: report it with synthetic data. (A panic the core cannot catch, such as one
during another panic, aborts the app; see
[native crash symbolication](platforms.md#native-crash-symbolication).)

A failure of the native module itself is reported the same way, never as the caller's
input (`INVALID_ARGUMENT`) or the wallet's storage (`STORAGE_ERROR`): a JSI call that
throws, an owner-thread call that rejects, or a result the SDK cannot read. Opening a
wallet then fails with `RUNTIME_UNAVAILABLE`, or `PROTOCOL_MISMATCH` when the JavaScript
and native packages are from different versions, and so does `defineNetwork`. Do not
restore or wipe the wallet's storage for either: check the native package and its
version.

## Cancel a read

```ts
import type { PublicClient } from '@zcashlabs/zcash.js';

export async function cancellableTip(client: PublicClient) {
  const controller = new AbortController();
  const request = client.getTip({ signal: controller.signal });
  controller.abort();
  return request; // rejects if cancellation wins
}
```

Pass genuine `AbortSignal` instances rather than object-shaped substitutes. Stop consuming streams with `break`, `return()`, or a signal. Cancellation after a write or dispatch may leave committed work, so use the operation journal to determine the next action.

A wallet call that is still queued fails with `ABORTED` as soon as its signal aborts. A call
the wallet runtime has already started gets 50 milliseconds to finish: if it does, the
error records what it committed; if not, the call fails with `ABORTED` then, without
waiting for the runtime, and whether its write landed is unknown. A native call that never
returns (a stalled stream or thread) therefore does not hold a cancel button. The runtime
stays busy with that call, so later wallet calls queue behind it until it finishes or the
wallet closes.

Await `wallet.close()`. It stops admission and drains accepted work at safe boundaries. Dispose caller-owned signers, signer bindings, viewing handles, and PCZT handles separately. The [walkthrough](walkthrough.md) demonstrates cleanup even when an earlier cleanup step fails.

`close()` settles within 30 seconds. If the wallet's runtime has not finished by then
(a native call or worker that stopped answering), `close()` stops the runtime as if it
had crashed and rejects with `TIMEOUT`, stage `runtime`, recovery `reopen`. Calls still
waiting on it fail with `WORKER_CRASHED`, and other wallets sharing that runtime are
invalidated. A new `createWalletClient` starts a fresh runtime. A file-backed wallet
may report `STORAGE_BUSY` until the stopped runtime releases its directory: retry.
