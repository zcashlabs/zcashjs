import { createWalletClient } from "@zcashlabs/zcash.js";
import { createVoting } from "@zcashlabs/zcash.js-voting";
import { createEngine } from "@zcashlabs/zcash.js-voting/engine";

declare const endpoint: string; // application-selected lightwalletd endpoint
declare const config: string; // pinned static voting config URL
declare const hotkeySecret: Uint8Array; // app-owned, kept like a mnemonic

const engine = await createEngine({ root: '/var/lib/my-app/zcash' });
const wallet = await createWalletClient(endpoint, {
  network: 'testnet', runtime: { engine }, storage: { kind: 'native-filesystem', path: '/wallet' },
});
const voting = await createVoting(wallet, { engine, config, network: 'testnet', walletId: 'main' });
for (const { roundId } of voting.rounds()) {
  const report = await voting.advance(roundId, { hotkeySecret });
  if (report.quiescence.kind === 'needs_ballot') break;
}
await voting.close();
await wallet.close();
await engine.close();
