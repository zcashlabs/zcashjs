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
On React Native, opening a wallet with JavaScript built for another revision of the native
library (an over-the-air update that changed the SDK) fails with `PROTOCOL_MISMATCH` and
`detail: 'NATIVE_REVISION_MISMATCH'`; see [upgrading](upgrading.md#over-the-air-updates).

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
from a backup or rebuild the wallet from its seed. `MIGRATION_REQUIRED` means that an
intact wallet was written by a newer schema, or that a forward migration failed; see
[upgrading](upgrading.md#wallet-database-across-sdk-versions).
`accounts.remove` reports `ACCOUNT_BUSY` while a payment for the account is neither
complete (every step mined) nor abandoned.
`INVALID_AUTHORIZATION` and `REVIEW_MISMATCH` remain reserved for
compatibility and are not currently emitted by the bundled runtime.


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

Await `wallet.close()`. It stops admission and drains accepted work at safe boundaries. Dispose caller-owned signers, signer bindings, viewing handles, and PCZT handles separately. The [walkthrough](walkthrough.md) demonstrates cleanup even when an earlier cleanup step fails.
