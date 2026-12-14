// The SDK as guide-recovery-regtest.mjs gives it to the guide's MobileWallet: the Node build
// (the React Native host library is not needed to exercise the module's recovery logic), with
// seams. While globalThis.__guideSendFaults is an array, wallets opened then take each send()
// from it until it is empty; a fault gets the real wallet and the send's input. While
// globalThis.__guideBusy holds counts by method (send, getBalance, list), that many calls of
// each fail first as a concurrent sync write makes them fail: STORAGE_BUSY marked retryable
// (the status read's error), or CURSOR_STALE for operations.list.
import { createWalletClient as create } from '../../dist/src/index.js';
import { failure } from '../../dist/src/errors.js';

export * from '../../dist/src/index.js';

const busy = (name, call) => (...input) => {
  const counts = globalThis.__guideBusy;
  if (counts?.[name] > 0) {
    counts[name]--;
    return Promise.reject(name === 'list'
      ? failure('CURSOR_STALE', 'observation', 'correct-input', 'Payment cursor is stale.')
      : failure('STORAGE_BUSY', 'sync', 'none', 'Wallet changed during the status read.', true));
  }
  return call(...input);
};

export async function createWalletClient(...args) {
  const wallet = await create(...args);
  const faults = globalThis.__guideSendFaults;
  if (!faults) return wallet;
  return Object.create(wallet, {
    send: { value: busy('send', (...input) => (faults.length ? faults.shift()(wallet, ...input) : wallet.send(...input))) },
    getBalance: { value: busy('getBalance', (...input) => wallet.getBalance(...input)) },
    operations: { value: Object.create(wallet.operations, {
      list: { value: busy('list', (...input) => wallet.operations.list(...input)) } }) },
  });
}
