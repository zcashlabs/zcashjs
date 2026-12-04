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

// Rounds still taking ballots. round() fetches and checks each one on the vote chain, so look
// at the newest few only.
export async function openRounds(session, max = 10) {
  const open = [];
  for (const { roundId } of session.rounds().slice(-max).reverse()) {
    const round = await session.round(roundId).catch(() => undefined);
    if (round?.status === voting.RoundStatus.ACTIVE && round.voteEndTime > Date.now() / 1000) open.push({ roundId, round });
  }
  return open;
}

/** Imports the account (once), syncs to the round's snapshot and checks its eligibility. */
export async function eligibility({ zcash, wallet, light, session, roundId, round, mnemonic, birthday }) {
  let [account] = await wallet.accounts.list();
  if (!account) {
    const resolved = await zcash.resolveBirthday({ light, firstScanHeight: birthday });
    ({ account } = await wallet.accounts.import({ mnemonic: new TextEncoder().encode(mnemonic), accountIndex: zcash.accountIndex(0), birthday: resolved }));
  }
  const state = await light.getTreeState({ height: Number(round.roundParams.snapshot_height) });
  await wallet.sync({ target: state.point });
  const treeState = state.encoded;
  const result = await session.eligibility(roundId, { accountId: account.id, treeState }).catch(error => {
    // An account without notes at the snapshot: reported as such, or as NOT_ELIGIBLE.
    if (error?.code === 'NOT_ELIGIBLE') return { eligible: false };
    throw error;
  });
  return { accountId: account.id, treeState, result };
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
 * after a restart, with the same hotkey, until nothing is left to do.
 */
export async function vote({ session, roundId, round, accountId, treeState, mnemonic, log }) {
  const hotkeySecret = await hotkey(session, roundId);
  // The mnemonic as UTF-8 bytes, cleared after signer() (a string could not be cleared).
  const bytes = new TextEncoder().encode(mnemonic);
  let signerToken;
  try { signerToken = await session.signer(accountId, bytes); } finally { bytes.fill(0); }
  const [first, ...rest] = round.proposals;
  await session.ballot(roundId, [{ proposalId: first.id, option: first.options[0].index },
    ...rest.map(p => ({ proposalId: p.id, option: null }))]);
  await session.setupBundles(roundId, { accountId, treeState });
  for (let pass = 1; pass <= 10; pass++) {
    const { quiescence } = await session.advance(roundId, { hotkeySecret, delegation: { accountId, signerToken, treeState } });
    log(`Round pass ${pass}: ${quiescence.kind}`);
    if (['background_share_work_only', 'no_work_left', 'round_closed'].includes(quiescence.kind)) return quiescence.kind;
  }
  return 'unfinished';
}
