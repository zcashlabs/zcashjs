// The SDK as the guide's modules import it (see guide-modules.check.js), with seams for
// what the offline scenario cannot cause: while globalThis.__guideSendFaults is an array,
// wallets opened then take each send() from it until it is empty, and while
// globalThis.__guideBalance is a function, their getBalance() returns what it makes of the
// real balance. Voting gets the SDK's own wallets: the scenario turns the seams off first.
import { createWalletClient as create } from '../../dist/react-native/index.js';

export * from '../../dist/react-native/index.js';

export async function createWalletClient(...args) {
  const wallet = await create(...args);
  const faults = globalThis.__guideSendFaults;
  if (!faults) return wallet;
  // The client is frozen: a child object overrides send and inherits the rest.
  return Object.create(wallet, {
    send: { value: (...input) => (faults.length ? faults.shift()(...input) : wallet.send(...input)) },
    getBalance: { value: async (...input) => {
      const balance = await wallet.getBalance(...input);
      return globalThis.__guideBalance ? globalThis.__guideBalance(balance) : balance;
    } },
  });
}
