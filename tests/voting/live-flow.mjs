// The whole voting flow against a live stack (#293), shared by the Node and React Native
// runs of tests/voting/live.check.js: a funded account is imported and synced to the round's
// snapshot, its notes are delegated to a voting hotkey (ZKP1, with PIR), one proposal is voted
// (ZKP2) and cast on the vote chain, and the round runs until its shares are delivered to the
// helpers. Everything goes through the public API; the only observation point is the `fetch`
// the voting package is given, which records each request's method, path and status.
//
// Inputs come from the environment (see tests/README.md); no secret is ever printed.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// zcash_voting's vote-chain and helper routes.
export const CAST = /\/shielded-vote\/v1\/(delegate-and-cast-vote-batch|delegate-vote|cast-vote|cast-vote-batch)$/;
export const SHARES = /\/shielded-vote\/v1\/shares$/;
// Quiescence kinds once the app has nothing left to do in the foreground.
const SETTLED = ['background_share_work_only', 'no_work_left'];
const ACTIVE = 1;

/** The live inputs, or the names of the missing ones. */
export function liveInputs(env = process.env) {
  const inputs = {
    config: env.ZCASHJS_VOTING_LIVE_CONFIG,
    endpoint: env.ZCASHJS_VOTING_LIVE_LIGHTWALLETD,
    mnemonicFile: env.ZCASHJS_VOTING_LIVE_MNEMONIC_FILE,
    birthday: env.ZCASHJS_VOTING_LIVE_BIRTHDAY,
  };
  const missing = Object.entries({
    ZCASHJS_VOTING_LIVE_CONFIG: inputs.config, ZCASHJS_VOTING_LIVE_LIGHTWALLETD: inputs.endpoint,
    ZCASHJS_VOTING_LIVE_MNEMONIC_FILE: inputs.mnemonicFile, ZCASHJS_VOTING_LIVE_BIRTHDAY: inputs.birthday,
  }).filter(([, value]) => !value).map(([name]) => name);
  return {
    missing,
    ...inputs,
    birthday: Number(inputs.birthday),
    network: env.ZCASHJS_VOTING_LIVE_NETWORK ?? 'testnet',
    roundId: env.ZCASHJS_VOTING_LIVE_ROUND || undefined,
    platforms: (env.ZCASHJS_VOTING_LIVE_PLATFORMS ?? 'node,react-native').split(',').map(p => p.trim()).filter(Boolean),
    accounts: (env.ZCASHJS_VOTING_LIVE_ACCOUNTS ?? '0,1').split(',').map(Number),
    stateDir: env.ZCASHJS_VOTING_LIVE_STATE_DIR || undefined,
    budgetMs: Number(env.ZCASHJS_VOTING_LIVE_BUDGET_SECONDS ?? 1800) * 1000,
  };
}

/** `fetchImpl` recording every request's method, path and status (never bodies) into `log`. */
export function observedFetch(fetchImpl, log) {
  return async (url, init = {}) => {
    const entry = { method: init.method ?? 'GET', path: new URL(url).pathname, status: undefined };
    log.push(entry);
    try {
      const response = await fetchImpl(url, init);
      entry.status = response.status;
      return response;
    } catch (error) {
      entry.status = `failed: ${error?.message ?? error}`;
      throw error;
    }
  };
}

/** The hotkey for this account and round: loaded when one was kept, else created and kept first (#299). */
async function hotkeyFor(voting, directory, name) {
  const file = join(directory, `${name}.hotkey`);
  if (existsSync(file)) return Uint8Array.from(Buffer.from(readFileSync(file, 'utf8').trim(), 'hex'));
  const { secret } = await voting.generateHotkey();
  writeFileSync(file, Buffer.from(secret).toString('hex'), { mode: 0o600 });
  chmodSync(file, 0o600);
  return secret;
}

/**
 * Runs the flow on one platform. `open(path)` opens the wallet client at `path` (a directory
 * name the platform maps to its storage); `votingOptions` are createVoting's platform options
 * (the engine on Node). Returns what the run observed, for the check to assert on.
 */
export async function runLiveFlow({ sdk, createVoting, open, votingOptions = {}, fetchImpl, inputs, platform, accountIndex, stateDir }) {
  const log = [];
  const say = (...args) => console.error(`[${platform}]`, ...args);
  const mnemonic = readFileSync(inputs.mnemonicFile, 'utf8').trim();
  const results = { platform, passes: [] };
  const wallet = await open(`wallet-${platform}-${accountIndex}`);
  try {
    const light = await sdk.createLightClient(inputs.endpoint, { network: inputs.network });
    let [account] = await wallet.accounts.list();
    if (!account) {
      const birthday = await sdk.resolveBirthday({ light, firstScanHeight: inputs.birthday });
      ({ account } = await wallet.accounts.import({
        mnemonic: new Uint8Array(Buffer.from(mnemonic, 'utf8')), accountIndex: sdk.accountIndex(accountIndex), birthday,
      }));
    }
    const accountId = account.id;
    const voting = await createVoting(wallet, {
      ...votingOptions, config: inputs.config, network: inputs.network, walletId: `live-${platform}-${accountIndex}`,
      fetch: observedFetch(fetchImpl, log),
    });
    try {
      // The round: the one named, or the first the config authenticates that is still open.
      let roundId = inputs.roundId, round;
      if (roundId) round = await voting.round(roundId);
      else {
        for (const listed of voting.rounds()) {
          const candidate = await voting.round(listed.roundId).catch(() => undefined);
          if (candidate?.status === ACTIVE && candidate.voteEndTime > Date.now() / 1000) {
            ({ roundId } = listed);
            round = candidate;
            break;
          }
        }
      }
      if (!round) throw Error('no open round: set ZCASHJS_VOTING_LIVE_ROUND or open one');
      results.roundId = roundId;
      const snapshot = Number(round.roundParams.snapshot_height);
      say('round', roundId.slice(0, 12), 'snapshot', snapshot, 'proposals', round.proposals.length);

      const state = await light.getTreeState({ height: snapshot });
      const synced = await wallet.sync({ target: state.point });
      say('synced to', synced.scan?.fullyScannedHeight);
      const treeState = state.encoded;
      results.eligibility = await voting.eligibility(roundId, { accountId, treeState })
        .catch(error => { if (error?.code === 'NOT_ELIGIBLE') return { eligible: false }; throw error; });
      if (!results.eligibility.eligible) throw Error(`account ${accountIndex} holds no eligible notes at the snapshot`);

      const hotkeySecret = await hotkeyFor(voting, stateDir, `${platform}-${accountIndex}-${roundId}`);
      const signerToken = await voting.signer(accountId, mnemonic);
      // One proposal voted, the rest skipped: one ZKP2 and one cast.
      const [first, ...rest] = round.proposals;
      await voting.ballot(roundId, [{ proposalId: first.id, option: first.options[0].index },
        ...rest.map(p => ({ proposalId: p.id, option: null }))]);
      results.bundles = await voting.setupBundles(roundId, { accountId, treeState });
      say('bundles', results.bundles.bundle_count);

      const delegation = { accountId, signerToken, treeState };
      const deadline = Date.now() + inputs.budgetMs;
      let report, sharesBefore;
      for (let pass = 1; Date.now() < deadline; pass++) {
        report = await voting.advance(roundId, { hotkeySecret, delegation });
        const kind = report.quiescence.kind;
        results.passes.push(kind);
        say(`advance ${pass}:`, kind);
        if (!SETTLED.includes(kind) && !['failures', 'chain_recovery_stalled', 'pass_budget_exhausted'].includes(kind)) {
          throw Error(`the round stopped at ${kind}: ${JSON.stringify(report.quiescence).slice(0, 500)}`);
        }
        if (SETTLED.includes(kind)) {
          if (log.some(r => r.method === 'POST' && SHARES.test(r.path) && r.status >= 200 && r.status < 300)) break;
          // The remaining shares are deliberately delayed; run once more as if near the round's
          // end, when they are all due.
          if (sharesBefore !== undefined) break;
          sharesBefore = log.length;
          report = await voting.advance(roundId, {
            hotkeySecret, delegation, nowSeconds: Math.max(Math.floor(Date.now() / 1000), round.voteEndTime - 300),
          });
          results.passes.push(`${report.quiescence.kind} (late)`);
          say('advance (late):', report.quiescence.kind);
          if (log.some(r => r.method === 'POST' && SHARES.test(r.path) && r.status >= 200 && r.status < 300)) break;
        }
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
      results.quiescence = report?.quiescence.kind;
    } finally { await voting.close(); }
  } finally { await wallet.close(); }
  const ok = r => typeof r.status === 'number' && r.status >= 200 && r.status < 300;
  results.casts = log.filter(r => r.method === 'POST' && CAST.test(r.path) && ok(r)).map(r => r.path.split('/').at(-1));
  results.sharesDelivered = log.filter(r => r.method === 'POST' && SHARES.test(r.path) && ok(r)).length;
  results.pirQueries = log.filter(r => r.method === 'POST' && /\/tier1\/query$/.test(r.path) && ok(r)).length;
  results.requests = log.length;
  return results;
}

/** The directory runs keep their wallets and hotkeys in (created). */
export function stateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}
