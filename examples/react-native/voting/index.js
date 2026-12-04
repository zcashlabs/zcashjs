// Voting with @zcashlabs/zcash.js-voting, on the voting build of the native core. Both are
// installed only by `npm run setup:voting` (see README.md); with the wallet build the
// voting screen is left out. A require() alone in a try block is an optional dependency
// to Metro, so the app bundles either way.
let voting, secureStore;
try { voting = require('@zcashlabs/zcash.js-voting'); } catch { voting = undefined; }
// The hotkey must be the one the notes were delegated to on every run: deriveHotkey() recovers it
// from the account and round, and a copy is cached in the platform's secure storage (Keychain, Keystore).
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

/**
 * The account's hotkey for this round: the cached copy, or derived again from the signer and cached.
 * deriveHotkey() gives the same hotkey for the same mnemonic, account and round on any device, so a
 * lost copy (an uninstall, a new phone, or an Android item expo-secure-store can no longer decrypt)
 * costs only a mnemonic, never the vote (#347).
 */
async function hotkey(session, roundId, accountId, signerToken) {
  if (!secureStore) throw Error('expo-secure-store is not installed: run npm run setup:voting');
  const key = `zcashjs-voting-hotkey.example.${accountId}.${roundId}`;
  // Readable after first unlock, as a background share pass on a locked phone needs (#333).
  const options = { keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
  const kept = await secureStore.getItemAsync(key, options);
  if (kept) return Uint8Array.from(kept.match(/../g), byte => parseInt(byte, 16));
  // A round this example started before #347 is bound to a random hotkey, stored under the old key: keep using it.
  const legacy = await secureStore.getItemAsync(`zcashjs-voting-hotkey-${roundId.slice(0, 32)}`);
  if (legacy) return Uint8Array.from(legacy.match(/../g), byte => parseInt(byte, 16));
  const { secret } = await session.deriveHotkey(roundId, { accountId, signerToken });
  await secureStore.setItemAsync(key, Array.from(secret, byte => byte.toString(16).padStart(2, '0')).join(''), options);
  return secret;
}

/**
 * Votes the round's first proposal (its first option; the rest skipped): delegation (ZKP1),
 * the vote (ZKP2), its cast and the first share. Each advance() is resumable: run it again
 * after a restart, with the same hotkey, until nothing is left to do. `signal` stops it
 * (ABORTED) when the app goes to the background.
 */
export async function vote({ session, roundId, round, accountId, treeState, signerToken, signal, log }) {
  const hotkeySecret = await hotkey(session, roundId, accountId, signerToken);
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
