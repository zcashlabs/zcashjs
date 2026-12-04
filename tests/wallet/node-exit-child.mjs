// Child process for node-exit.test.js: it must exit by itself once the wallet closes.
// Nothing here may keep the event loop alive; the parent kills it if it does not exit.
import { createWalletClient } from '@zcashlabs/zcash.js';
import { chain, phrase, network, tip } from './empty-chain-fixture.js';

const mode = process.argv[2];
const wallet = await createWalletClient({ network, light: chain(), recovery: { mode: 'offline' },
  confirmations: { trusted: 1, untrusted: 1, allowZeroConfirmationShielding: true },
  observation: { pollIntervalMs: 1000, maxBufferedUpdates: 16 }, storage: { kind: 'memory' } });
let signer;
try {
  if (mode !== 'open-close') {
    // The caller-owned signer outlives its wallet and is never disposed here.
    ({ signer } = await wallet.accounts.import({ mnemonic: new TextEncoder().encode(phrase),
      accountIndex: 0, birthday: 'fullScan' }));
    const synced = await wallet.sync();
    if (synced.scan.fullyScannedHeight !== tip) throw Error(`synced to ${synced.scan.fullyScannedHeight}`);
  }
} finally { await wallet.close(); }
// A signer call after close still completes: its authority holds Node while busy.
if (mode === 'dispose-after-close') await signer.dispose();
process.stdout.write(`closed ${JSON.stringify(process.getActiveResourcesInfo().filter(name => name !== 'PipeWrap'
  && name !== 'TTYWrap'))}\n`);
