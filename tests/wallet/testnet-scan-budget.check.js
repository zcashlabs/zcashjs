// Opt-in, live (#355): `node --test --test-force-exit tests/wallet/testnet-scan-budget.check.js`.
// --test-force-exit: after a sync, a closed wallet can leave two MessagePorts referenced, which
// keeps Node alive (tracked separately).
// Testnet blocks near 4683842 and 4688444 carry ~300 Orchard actions each, so 16 of them
// overrun the native per-batch commitment budget; sync must split the batch and pass them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { accountIndex, createLightClient, createWalletClient, resolveBirthday } from '@zcashlabs/zcash.js';

const endpoint = process.env.ZCASHJS_TESTNET_ENDPOINT ?? 'https://testnet.zec.rocks:443';
const mnemonic = () => new TextEncoder().encode(`${'abandon '.repeat(23)}art`);

for (const [from, past] of [[4683800, 4683900], [4688400, 4688500]]) {
  test(`testnet sync passes the busy blocks between ${from} and ${past}`, { timeout: 600_000 }, async () => {
    const light = await createLightClient(endpoint, { network: 'testnet' });
    const birthday = await resolveBirthday({ light, firstScanHeight: from });
    const { point: target } = await light.getTreeState({ height: past });
    const wallet = await createWalletClient(endpoint, { network: 'testnet', storage: { kind: 'memory' } });
    try {
      await wallet.accounts.import({ mnemonic: mnemonic(), accountIndex: accountIndex(0), birthday });
      const status = await wallet.sync({ target });
      assert.equal(status.scan.fullyScannedHeight, past);
    } finally {
      await wallet.close();
    }
  });
}
