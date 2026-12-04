// Voting with @zcashlabs/zcash.js-voting, on the voting build of the native core. Both are
// installed only by `npm run setup:voting` (see README.md); with the wallet build the
// voting screen is left out. A require() alone in a try block is an optional dependency
// to Metro, so the app bundles either way.
let voting, secureStore;
try { voting = require('@zcashlabs/zcash.js-voting'); } catch { voting = undefined; }
// The hotkey must outlive the app: a new one after a restart would not match the one the
// notes were delegated to. It goes in the platform's secure storage (Keychain, Keystore).
try { secureStore = require('expo-secure-store'); } catch { secureStore = undefined; }

/** The voting package, or undefined with the wallet build of the native core. */
export const votingPackage = () => voting;

/**
 * Imports the account (once), takes its signer token, syncs to the round's snapshot and
 * checks its eligibility. `mnemonic` is UTF-8 bytes, which the caller clears once this
 * returns: the signer token stands in for it from then on (until the wallet closes).
 */
export async function eligibility({ zcash, wallet, light, session, roundId, round, mnemonic, birthday }) {
  let [account] = await wallet.accounts.list();
  if (!account) {
    const resolved = await zcash.resolveBirthday({ light, firstScanHeight: birthday });
    ({ account } = await wallet.accounts.import({ mnemonic, accountIndex: zcash.accountIndex(0), birthday: resolved }));
  }
  const signerToken = await session.signer(account.id, mnemonic);
  const state = await light.getTreeState({ height: Number(round.roundParams.snapshot_height) });
  await wallet.sync({ target: state.point });
  const treeState = state.encoded;
  const result = await session.eligibility(roundId, { accountId: account.id, treeState }).catch(error => {
    // An account without notes at the snapshot: reported as such, or as NOT_ELIGIBLE.
    if (error?.code === 'NOT_ELIGIBLE') return { eligible: false };
    throw error;
  });
  return { accountId: account.id, signerToken, treeState, result };
}

/** The hotkey for this round: loaded from secure storage, or created and stored before first use (never once lost). */
async function hotkey(session, roundId) {
  if (!secureStore) throw Error('expo-secure-store is not installed: run npm run setup:voting');
  const key = `zcashjs-voting-hotkey-${roundId.slice(0, 32)}`;
  const kept = await secureStore.getItemAsync(key);
  if (kept) return Uint8Array.from(kept.match(/../g), byte => parseInt(byte, 16));
  // null is not proof nothing was stored: on Android it is also what expo-secure-store returns for an item it can
  // no longer decrypt. A round already bound to a hotkey cannot use a new one, so ask the engine first: a run
  // without a hotkey drives only what needs none, and reports the round's plan.
  const { quiescence, plan } = await session.advance(roundId);
  if (plan ? plan.hotkey_bound : quiescence.kind !== 'round_closed') {
    throw Error('The voting hotkey for this round is lost from secure storage: its vote cannot be completed');
  }
  const { secret } = await session.generateHotkey();
  await secureStore.setItemAsync(key, Array.from(secret, byte => byte.toString(16).padStart(2, '0')).join(''));
  return secret;
}

/**
 * Votes the round's first proposal (its first option; the rest skipped): delegation (ZKP1),
 * the vote (ZKP2), its cast and the first share. Each advance() is resumable: run it again
 * after a restart, with the same hotkey, until nothing is left to do. `signal` stops it
 * (ABORTED) when the app goes to the background.
 */
export async function vote({ session, roundId, round, accountId, treeState, signerToken, signal, log }) {
  const hotkeySecret = await hotkey(session, roundId);
  const [first, ...rest] = round.proposals;
  await session.ballot(roundId, [{ proposalId: first.id, option: first.options[0].index },
    ...rest.map(p => ({ proposalId: p.id, option: null }))]);
  await session.setupBundles(roundId, { accountId, treeState });
  for (let pass = 1; pass <= 10; pass++) {
    const { quiescence } = await session.advance(roundId, { hotkeySecret, delegation: { accountId, signerToken, treeState }, signal });
    log(`Round pass ${pass}: ${quiescence.kind}`);
    if (['background_share_work_only', 'no_work_left', 'round_closed'].includes(quiescence.kind)) return quiescence.kind;
  }
  return 'unfinished';
}

/**
 * The round's delayed shares (`background_share_work_only`): one trackShares() pass, then the
 * next after the delay it asks for, until none is pending or `signal` aborts (the app went to
 * the background, or the screen closed). A real app also runs a pass from a background task.
 */
export async function trackShares({ session, roundId, signal, log }) {
  while (!signal.aborted) {
    const pass = await session.trackShares(roundId, { signal });
    log(`Shares: ${pass.confirmed.length} confirmed, ${pass.unconfirmed_at_entry ?? 0} were pending`);
    if (pass.next_delay_seconds === null) return;
    await new Promise(resolve => {
      const timer = setTimeout(resolve, pass.next_delay_seconds * 1000);
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
}
