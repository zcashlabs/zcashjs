// The SDK as the guide's modules import it (see guide-modules.check.js), with one seam for
// failures the offline scenario cannot cause: while globalThis.__guideSendFaults is an array,
// wallets opened then take each send() from it until it is empty. Voting gets the SDK's own
// wallets: the scenario turns the seam off first.
import { createWalletClient as create } from '../../dist/react-native/index.js';

export * from '../../dist/react-native/index.js';

export async function createWalletClient(...args) {
  const wallet = await create(...args);
  const faults = globalThis.__guideSendFaults;
  if (!faults) return wallet;
  // The client is frozen: a child object overrides send and inherits the rest.
  return Object.create(wallet, {
    send: { value: (...input) => (faults.length ? faults.shift()(...input) : wallet.send(...input)) },
  });
}
