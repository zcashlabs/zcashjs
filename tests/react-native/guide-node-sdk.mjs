// The SDK as guide-recovery-regtest.mjs gives it to the guide's MobileWallet: the Node build
// (the React Native host library is not needed to exercise the module's recovery logic), with
// one seam. While globalThis.__guideSendFaults is an array, wallets opened then take each
// send() from it until it is empty; a fault gets the real wallet and the send's input.
import { createWalletClient as create } from '../../dist/src/index.js';

export * from '../../dist/src/index.js';

export async function createWalletClient(...args) {
  const wallet = await create(...args);
  const faults = globalThis.__guideSendFaults;
  if (!faults) return wallet;
  return Object.create(wallet, {
    send: { value: (...input) => (faults.length ? faults.shift()(wallet, ...input) : wallet.send(...input)) },
  });
}
