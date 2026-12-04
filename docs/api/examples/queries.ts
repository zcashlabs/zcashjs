import { formatZec } from "@zcashlabs/zcash.js";
import type { AccountId, ScanState, WalletBalance, WalletClient } from "@zcashlabs/zcash.js";

declare const wallet: WalletClient;
declare const accountId: AccountId;
declare function showUnavailable(scan: ScanState): void;
// spendableZec: what a send can use now. legacyOrchard: part of the total is legacy Orchard,
// which this SDK can never spend: warn on it.
declare function showBalance(
  totalZec: string, spendableZec: string, legacyOrchard: boolean, balance: WalletBalance,
): void;

const balance = await wallet.getBalance({ accountId });
if (balance.amounts === null) showUnavailable(balance.scan);
else {
  // The default policy spends Ironwood only; for other policies see queries.md.
  const { amounts } = balance;
  showBalance(formatZec(amounts.total), formatZec(amounts.ironwood.spendable), amounts.unsupportedLegacy !== null, balance);
}
const history = await wallet.getHistory({ accountId, limit: 50 });
if (history.nextCursor !== null) {
  await wallet.getHistory({ accountId, limit: 50, cursor: history.nextCursor });
}
const first = history.items[0];
if (first) await wallet.getTransaction({ txid: first.txid });
await wallet.listNotes({ accountId }); // all known states
await wallet.listUtxos({ accountId, spendState: 'unspent' }); // not an eligibility verdict
