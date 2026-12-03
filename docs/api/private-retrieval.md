# Private retrieval

Private information retrieval lets the wallet ask a server for chain data without the
server learning what it asked about. It is opt-in, product by product, through the
wallet's `pir` option; with it unset, the SDK sends no PIR traffic and never falls back
silently between private and public lookups.

```ts
import type { NetworkDefinition, TxId, WalletStorage } from '@zcashlabs/zcash.js';
import { createWalletClient } from '@zcashlabs/zcash.js';

export async function checkPrivately(endpoint: string, storage: WalletStorage, txid: TxId) {
  const wallet = await createWalletClient(endpoint, {
    storage,
    pir: { status: { origin: 'https://wallet-pir.valargroup.dev' } },
  });
  try {
    return await wallet.privateStatus({ txid }); // { state: 'notFound' | 'mempool' | 'mined' | 'forked', height? }
  } finally { await wallet.close(); }
}
```

- **Status:** `wallet.privateStatus({ txid })` observes a transaction's chain status. The
  server sees an encrypted query, never the txid. The server's snapshot must be anchored
  to a block the wallet itself scanned (one of its last 1000), so sync first. A
  manifest naming any other block is refused before a session is opened.
- **Receiver:** `wallet.recoverReceivers({ accountId })` runs one round of private recovery
  for payments sent to the account's one-time Ironwood receivers (`pir.receiver`). The
  first round enables recovery for the account, and it stays on. Found payments wait for
  ordinary sync to admit them (`awaitingAdmission`). `upgradeRequired` means the service
  needs a newer SDK.
- **Enhance:** with `pir.enhance`, sync completes protected Ironwood notes by tree
  position over PIR. Those transactions are then never fetched from lightwalletd. It needs
  a native or WASI engine (`runtime.engine`, or React Native): the PIR client needs a clock
  that the browser WASM wallet lacks, so creating that wallet with `pir.enhance` fails with
  `RUNTIME_UNAVAILABLE`. A server snapshot newer than the wallet's scan, or one that
  doesn't match it, is skipped and those notes wait for a later pass. The mode belongs to
  the open wallet: open it with `pir.enhance` every time, or protected transactions are
  fetched from lightwalletd again. A PIR failure doesn't stop the rest of the sync; the
  sync completes and then rejects with that error.
- Requests go through `pir.fetch` (or the global `fetch`), all at once when a step has
  several, each bounded by `pir.timeoutMs` (default 60 seconds). A response is refused
  past the size the protocol allows. With a fetch that cannot stream and no
  `Content-Length`, the platform buffers the body before that check (see
  [Platforms](platforms.md)).
- Valar Group publishes production (mainnet) servers only. Testnet and Regtest wallets
  have no public PIR server.
- PIR hides which record the wallet asks for, not that this device asked or when. The
  server sees the device's address and the timing of each query. To hide the address,
  pass a `pir.fetch` that goes through Tor or a proxy you trust, and one that sends no
  cookies (`credentials: 'omit'`), so queries cannot be linked through a cookie jar. A
  proxy sees what the server sees; it hides the address only from the server.
