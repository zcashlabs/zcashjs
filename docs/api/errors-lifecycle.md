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

`@zcashlabs/zcash.js-voting` follows the same contract with its own error type:
its failures are `VotingError`s, which `isZcashError` does not match, so `attempt` above
rethrows them. Test for them with the package's `isVotingError`, which works the same
way: a `code` to branch on and a fixed message without supplied URLs, with any foreign
text in `cause`. See [Coin-holder voting](voting.md#errors) for its codes.

| Code | Typical response |
| --- | --- |
| `INVALID_ARGUMENT` | Correct the supplied value or option |
| `NETWORK_MISMATCH` | Check network, endpoint, and runtime configuration |
| `METHOD_NOT_SUPPORTED` | Use a server/backend that implements the requested method |
| `SYNC_REQUIRED` | Revalidate/sync; if a finalized payment exists, recover that same operation rather than creating a replacement |
| `STALE_PROPOSAL` | Obtain a fresh proposal for review after resolving the retained intent |
| `SIGNER_REQUIRED` | Attach or supply an appropriate signer |
| `PROVING_MATERIAL_REQUIRED` | Configure matching local proof assets |
| `ASSET_UNAVAILABLE` | A proving parameter file could not be read, downloaded or written: retry when `retryable` (no network, a server error); otherwise fix `baseUrl` or the directory (see `detail`). On React Native, run `downloadProvingParameters` for the `nativeProving` directory |
| `ASSET_INTEGRITY` | A proving parameter file has the wrong size or digest and was not used: download it again. If a fresh download from the same host or package fails this way, use another one; retrying it does not help |
| `STORAGE_BUSY` | Another connection or owner holds a lock for a moment: retry (`retryable`). If it persists, release the other owner |
| `TRANSPORT_ERROR` | A server or network outage: retry (`retryable` when it comes from the wallet engine); check the endpoint if it persists. On React Native's native gRPC, `detail` names the cause (see below) |
| `ACCOUNT_BUSY` | Let the account's unresolved payment complete, abandon it, or (once signed or built) sync past its expiry plus the rewind window, then remove the account |
| `RESOURCE_LIMIT` | Reduce concurrent work or adjust the relevant configured budget |
| `CURSOR_STALE` | For pagination, restart from its first page; during sync, retry a fresh sync after reducing concurrent mutations |
| `OBSERVATION_UNAVAILABLE` | Follow the recovery action; finite calls may exhaust coherent-read retries. Wallet payment events/wait keep polling through narrowly classified tip lag until cancellation or timeout |
| `ABORTED`, `TIMEOUT` | Inspect progress and retained payment state before retrying |
| `RECOVERY_REQUIRED` | Inspect recorded state and the indicated recovery action |
| `INVALID_MNEMONIC` | Check the mnemonic's words, word count and checksum |
| `ENTROPY_UNAVAILABLE` | The runtime has no secure randomness: fix the runtime before creating an account or transaction |
| `PROTOCOL_MISMATCH` | A response or stored operation does not match the expected protocol; check the endpoint, and `detail` for the cause (such as `NATIVE_GRPC_ENDPOINT`) |
| `UNSUPPORTED_POOL` | Use a pool the authority, signer or network supports |
| `UNSUPPORTED_VERSION` | Use a data version or format this SDK supports |
| `TARGET_PINNING_UNSUPPORTED` | The source cannot pin a sync target: use a light client that serves tree states, or sync without a pinned target |
| `ACCOUNT_NOT_FOUND` | Use an account that exists in this wallet (`accounts.list()`) |
| `ACCOUNT_KEY_MISMATCH` | Use the signer or mnemonic that belongs to this account |
| `ACCOUNT_COLLISION` | The account already exists: use the existing account |
| `FULL_VIEWING_KEY_REQUIRED` | Use a full viewing key or a spending account for this operation |
| `INCOMING_ONLY_WALLET_UNSUPPORTED` | Import a full viewing key; incoming-only keys cannot create a wallet account |
| `RECEIVER_UNAVAILABLE` | The authority lacks the requested receiver: request other receivers or another index |
| `INVALID_DIVERSIFIER` | No Sapling address exists at this index: search with `addresses.find` |
| `DIVERSIFIER_EXHAUSTED` | The diversifier index range is used up: start from a lower index |
| `ADDRESS_SEARCH_LIMIT` | No address within `maxAttempts`: widen the search range |
| `ADDRESS_ALREADY_EXPOSED` | Choose an unused address index |
| `DISCOVERY_RANGE_UNSAFE` | Request a smaller range, within the supported discovery gap |
| `SIGNER_CAPABILITY_MISMATCH` | Use a signer that can authorize this account, pool and operation |
| `SIGNER_REJECTED` | The signer refused or failed: reattach it, then retry the authorization of the same operation |
| `INVALID_AUTHORIZATION`, `REVIEW_MISMATCH` | Reserved: not currently emitted |
| `INSUFFICIENT_FUNDS` | Reduce the amount, or wait for more funds to confirm and sync |
| `NOTHING_TO_SHIELD` | No eligible transparent funds: wait for confirmations, or lower the shielding threshold |
| `FEE_LIMIT_EXCEEDED` | Review the fee, then raise the configured maximum or reduce the payment |
| `INPUT_LOCKED` | Another operation reserves an input: resolve that operation first |
| `IDEMPOTENCY_CONFLICT` | The idempotency key belongs to another intent: use a new key, or the original intent |
| `PCZT_MULTI_STEP_UNSUPPORTED` | Split the payment, or use the wallet's own send flow, which supports multi-step proposals |
| `INVALID_PCZT` | Discard the PCZT; create it again from the wallet |
| `PCZT_ASSOCIATION_MISMATCH` | Combine only PCZTs of the same transaction and wallet operation |
| `BONSAI_SEND_REQUIRED` | The recipient takes only Bonsai payments: propose with explicit `funding` and `allowBonsaiRecipient` ([Bonsai payments](send-shield.md#bonsai-payments)) |
| `NOT_FOUND` | No saved Bonsai payment has this id: propose a new one |
| `ALREADY_SIGNED` | The Bonsai payment is already signed: do not sign or cancel it again |
| `INPUT_UNAVAILABLE` | A Bonsai input is spent, immature or held: `sync({ bonsai })`, then propose again |
| `SIGNATURE_INVALID` | The signed Bonsai PCZT does not verify: sign the exported request again |
| `CHANGE_UNAVAILABLE` | No Bonsai change key: provision keys with `addresses.bonsai`, or send `'max'` |
| `SIGNER_MISMATCH` | The phrase or signer does not own the Bonsai inputs: use the account's own phrase |
| `ROLE_PRECONDITION` | Complete the earlier PCZT or payment steps first |
| `PROOF_FAILED` | Check the transaction and proving parameters; recover the retained operation |
| `NOT_FINALIZED` | Finalize the transaction before submitting it |
| `OPERATION_NOT_FOUND` | Use an operation ID from this wallet (`operations.list()`) |
| `PAYMENT_BLOCKED` | A dependency is not ready: inspect the retained operation and resume it later |
| `TRANSACTION_EXPIRED` | Reconcile the retained operation before creating a replacement payment |
| `SUBMISSION_REJECTED` | Inspect the retained operation before any further action; do not blindly resend |
| `SUBMISSION_UNKNOWN` | Reconcile the same transaction before retrying; it may already be on chain |
| `STORAGE_ERROR` | Storage failed or is damaged: check its availability; restore or rebuild the wallet if it stays damaged (`detail` names some causes) |
| `STORAGE_QUOTA` | Free storage space, then reopen |
| `STORAGE_KEY_MISMATCH` | Open the wallet with the key (or the no-key setting) it was created with |
| `MIGRATION_REQUIRED` | The wallet was written by a newer schema: use a matching SDK version |
| `RUNTIME_UNAVAILABLE` | The wallet, codec or native runtime is missing or failed: check its configuration (on React Native, the native package) and follow `recovery` |
| `WORKER_CRASHED` | The runtime stopped: reopen the wallet; recover any retained operation |
| `STALE_HANDLE` | Reopen the handle's owner, or obtain a fresh handle |
| `WRONG_INSTANCE` | Use the proposal or handle with the wallet instance that created it |
| `CLOSED` | The wallet or handle is closed: open it again |

Setup failures identify endpoint requirements, transport policy fields, supported
network presets, and canonical custom-network parameter requirements. Messages
contain fixed SDK guidance, not supplied URLs, credentials, or secret values.
Branch on `code`; message wording is diagnostic text, not a stable API.

Where one public code groups several causes, `detail` carries the runtime's own tag:
for example `SCAN_FAILED` or `CHAIN_MISMATCH` under `PROTOCOL_MISMATCH`, or `SIGNAL_PROXY`
under `INVALID_ARGUMENT` for an `AbortSignal` wrapped in a `Proxy` on Node, or
`ADDRESS_REQUEST_INCOMPLETE` under `INVALID_ARGUMENT` for an address request that names some
but not all of its receivers (see [receive addresses](receive-addresses.md#receivers-available-by-default)), or
`NETWORK_ERROR`, `HTTP_STATUS` and `FILE_ERROR` under `ASSET_UNAVAILABLE` from a
proving-parameter download (see [proving parameters](platforms.md#proving-parameters)). It is a fixed
vocabulary, never server or file text. Use it for diagnostics and support, and keep
branching on `code`, except where this guide names a detail for a specific recovery
(such as `NATIVE_REVISION_MISMATCH` below).

Sync splits a scan batch that exceeds a native budget (blocks, bytes or note commitments)
and retries it smaller, down to one block. If a single block still exceeds it, which valid
chain data cannot do, sync fails with `RESOURCE_LIMIT`, `detail: 'SCAN_BATCH_LIMIT'`,
recovery `none` and `retryable: false`: no option changes that budget.

A gRPC-Web request that a native gRPC server answers (a standard lightwalletd such as
`testnet.zec.rocks`) fails with `PROTOCOL_MISMATCH` and `detail: 'NATIVE_GRPC_ENDPOINT'`.
Point that transport at a gRPC-Web endpoint or proxy instead; on React Native, omit
`transportOptions.fetch` to use native gRPC. A native gRPC request that a gRPC-Web-only
server answers fails with `detail: 'GRPC_WEB_ENDPOINT'`.

On React Native's native gRPC, a failure of the connection or of the HTTP exchange, rather
than a status the server sent, names its cause in `detail`, so an app can tell a mistyped
endpoint from an outage:

- `DNS_FAILED` (`TRANSPORT_ERROR`, `retryable`): the host name did not resolve. Check
  it, or the device's network.
- `CONNECT_FAILED` (`TRANSPORT_ERROR`, `retryable`): no connection to the host and port,
  such as a wrong port or a server that is down.
- `TLS_FAILED` (`TRANSPORT_ERROR`): the TLS handshake failed, such as a certificate the
  device does not trust or `https://` to a plaintext port. It is `retryable` only when the
  connection broke during the handshake.
- `CONNECTION_LOST` (`TRANSPORT_ERROR`, `retryable`): an open connection closed or
  stopped answering.
- `HTTP_STATUS`: the server answered with an HTTP error instead of gRPC, with the code of
  the gRPC mapping of that status (`METHOD_NOT_SUPPORTED` for 404, `TRANSPORT_ERROR`
  otherwise). Check the endpoint.
- `NOT_GRPC` (`PROTOCOL_MISMATCH`): the server does not speak gRPC over HTTP/2, such as
  a web site or `http://` to a TLS port.

A status the server sent itself, such as UNAVAILABLE, has no `detail`.

On React Native, opening a wallet with JavaScript built for another revision of the native
library (an over-the-air update that changed the SDK) fails with `PROTOCOL_MISMATCH` and
`detail: 'NATIVE_REVISION_MISMATCH'`; see [upgrading](upgrading.md#over-the-air-updates).

A proving-parameter download never lets the platform's own error escape: a `fetch` that
rejects or a body that breaks off is `ASSET_UNAVAILABLE` with `detail: 'NETWORK_ERROR'`,
`retryable` and recovery `none`, so an app that branches on `isZcashError` and `code`
handles a phone without network like any other failure.

On React Native's native gRPC, a connection that stops answering (after a network change,
for example) fails its calls, and an open `streamMempool`, with a `retryable`
`TRANSPORT_ERROR` within about 10 seconds of the keepalive PING that finds it, rather
than a `TIMEOUT` at the deadline or a stream that never ends. Retry the call or reopen the
stream; it connects again. See
[connection keepalive](platforms.md#native-grpc-connection-keepalive). Node's gRPC
transport does the same, with
[slightly different timing](platforms.md#node-grpc-connection-keepalive).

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
complete (every step mined) nor abandoned. A payment that keeps a signing artifact or
signed bytes but never reached the chain stops blocking once the wallet's synced tip
passes each unmined step's expiry by the rewind window (1000 blocks, as for PQ
reservations) and its input locks have lapsed.
`INVALID_AUTHORIZATION` and `REVIEW_MISMATCH` remain reserved for
compatibility and are not currently emitted by the bundled runtime.


### Voting codes

`@zcashlabs/zcash.js-voting` rejects with codes of its own (see
[Coin-holder voting](voting.md#errors)). Two of them say what to do without reading the
message:

| Code | Typical response |
| --- | --- |
| `SYNC_REQUIRED` | The wallet is not scanned to the round's snapshot height: sync it to that height, then call `eligibility`, `setupBundles` or `advance` again. |
| `RETRY_LATER` | The voting database is busy, a delegation bundle is locked by another run, or a PIR server is briefly unavailable: nothing was lost, call again later. |

`NOT_ELIGIBLE` means the account cannot vote in the round. `VOTING_FAILED` is any other
engine failure; the engine's text is in `error.cause`, for diagnostics, not for matching.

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
| `none` | Nothing to recover. The call was cancelled (`ABORTED`), the wallet is closed (`CLOSED`), or the failure is transient: retry when `retryable` is `true` (`STORAGE_BUSY`, `TRANSPORT_ERROR`, `ASSET_UNAVAILABLE` from a network failure). |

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
the wallet again. The rest of the app, and other wallets, keep running. Voting calls on
the same runtime report a panic with codes of their own, `RUNTIME_PANIC` and then
`DOMAIN_INVALID` (see [voting errors](voting.md#errors)): an app that votes handles both
sets by closing voting and the wallet and opening both again. A panic is a bug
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
