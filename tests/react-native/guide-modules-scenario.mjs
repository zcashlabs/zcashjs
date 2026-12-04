// Runs inside the simulated React Native environment (see guide-modules.check.js): the
// guide's MobileWallet, VotingSession, ForegroundWallet and openWallet, compiled from the markdown, with
// stand-ins for what the app imports (expo-secure-store, expo-crypto, expo-file-system,
// react-native's AppState, @scure/bip39, AsyncStorage), and the guide-sdk.mjs seam for send failures.
import './hermes-environment.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { ZAKURA_GUIDE_MODULES: compiled, ZAKURA_GUIDE_LIVE: live } = process.env;
const check = (ok, label) => { if (!ok) throw Error(label); };
const OFFLINE = 'http://127.0.0.1:1';
// Public BIP39 test vectors.
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const OTHER = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above';
const CREATED = `${'abandon '.repeat(23)}art`;
// A testnet transparent address (base58check, prefix 1d25) to pay offline: an unsynced
// wallet has no receive address of its own yet.
const TESTNET_TADDR = (() => {
  const payload = Buffer.concat([Buffer.from([0x1d, 0x25]), Buffer.alloc(20, 7)]);
  const sha = bytes => createHash('sha256').update(bytes).digest();
  const bytes = Buffer.concat([payload, sha(sha(payload)).subarray(0, 4)]);
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt(`0x${bytes.toString('hex')}`), text = '';
  while (n > 0n) { text = alphabet[Number(n % 58n)] + text; n /= 58n; }
  return text;
})();
const ROUND_ID = 'feb05137d34830ee7af826965b187bab1ee427f1db7af99df9bfade66331a72d';

// Hermes provides TextEncoder (the simulated environment removes it to keep the SDK honest).
globalThis.TextEncoder = globalThis[Symbol.for('zcash.test.TextEncoder')];
const encode = text => new TextEncoder().encode(text);
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(condition, label, ms = 120000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw Error(`timed out: ${label}`);
    await tick();
  }
}
const directories = [];
const fresh = name => { const d = mkdtempSync(join(tmpdir(), `zcash-rn-guide-${name}-`)); directories.push(d); return d; };

// expo-secure-store: items with their options. A biometric change invalidates the items stored
// with requireAuthentication. Reading one then finds nothing; writing over it fails, as
// expo-secure-store's iOS update of an existing item does when its biometrics are gone.
const SecureStore = {
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 3, WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  items: new Map(), log: [], prompts: 0, answer: 'accept', locked: false,
  canUseBiometricAuthentication: () => true,
  async getItemAsync(key) {
    if (this.locked) throw Error('User interaction is not allowed'); // before the first unlock
    const item = this.items.get(key);
    if (!item?.valid) return null;
    if (item.options.requireAuthentication) {
      this.prompts++;
      if (this.answer !== 'accept') throw Error('User canceled the authentication');
    }
    return item.value;
  },
  async setItemAsync(key, value, options = {}) {
    check(typeof value === 'string', 'SecureStore stores strings');
    this.log.push(`set ${key}`);
    if (this.items.get(key)?.valid === false) throw Error(`Could not update ${key}: its biometrics changed`);
    this.items.set(key, { value, options: { ...options }, valid: true });
  },
  async deleteItemAsync(key) { this.log.push(`delete ${key}`); this.items.delete(key); },
  changeBiometrics() { for (const item of this.items.values()) if (item.options.requireAuthentication) item.valid = false; },
};
const keyClass = options => ({ [SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY]: 'after-first-unlock',
  [SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY]: 'when-unlocked' })[options?.keychainAccessible]
  ?? String(options?.keychainAccessible);

// @react-native-async-storage/async-storage: it outlives the module, as across an app kill.
const AsyncStorage = {
  items: new Map(),
  async getItem(key) { return this.items.get(key) ?? null; },
  async setItem(key, value) { check(typeof value === 'string', 'AsyncStorage stores strings'); this.items.set(key, value); },
};
const storedSends = () => JSON.parse(AsyncStorage.items.get('zcash.pending-sends') ?? '{}');

// react-native's AppState, driven by the scenario.
const AppState = {
  currentState: 'active', listeners: new Set(),
  addEventListener(type, listener) {
    check(type === 'change', 'AppState change events');
    this.listeners.add(listener);
    return { remove: () => this.listeners.delete(listener) };
  },
  emit(state) { this.currentState = state; for (const listener of [...this.listeners]) listener(state); },
};

// expo-file-system's Directory and File, on file:// URIs.
const fsPath = uris => decodeURI(uris.join('/').replace(/^file:\/\//, ''));
class Directory {
  constructor(...uris) { this.path = fsPath(uris); }
  get exists() { return existsSync(this.path); }
  create() { mkdirSync(this.path); }
  delete() { rmSync(this.path, { recursive: true }); }
  async move(destination) { renameSync(this.path, destination.path); } // a promise, as on SDK 58
}
class File {
  constructor(...uris) { this.path = fsPath(uris); }
  get exists() { return existsSync(this.path); }
}

// Valar's staging config and round for voting (as voting-scenario.mjs), served as still open.
const fixtures = new URL('../../bindings/crates/voting/tests/fixtures/', import.meta.url);
const fixture = name => new Uint8Array(readFileSync(new URL(name, fixtures)));
const openRound = () => {
  const response = JSON.parse(new TextDecoder().decode(fixture('stage-round.json')));
  Object.assign(response.round, { status: 1, vote_end_time: 4102444800 });
  return encode(JSON.stringify(response));
};
const votingRequests = [];
let votingOnline = true;
const votingFetch = async url => {
  votingRequests.push(url);
  if (!votingOnline) throw TypeError('Network request failed');
  const body = url.endsWith('/static-voting-config.json') ? fixture('stage-static-voting-config.json')
    : url.endsWith('/dynamic-voting-config.json') ? fixture('stage-dynamic-voting-config.json')
      : url.endsWith(`/shielded-vote/v1/round/${ROUND_ID}`) ? openRound()
        : url.endsWith('/shielded-vote/v1/rounds') ? encode(JSON.stringify({ rounds: [JSON.parse(new TextDecoder().decode(openRound())).round] }))
          : undefined;
  const bytes = body ?? encode('not found');
  return { ok: !!body, status: body ? 200 : 404, headers: new Map(), arrayBuffer: async () => bytes.slice().buffer };
};

Object.assign(globalThis, {
  SecureStore, AsyncStorage, AppState, Directory, File,
  Crypto: { getRandomBytes: count => new Uint8Array(randomBytes(count)) },
  // @scure/bip39: the created account's phrase is a fixed test vector here.
  entropyToMnemonic: entropy => { check(entropy.length === 32, '256 bits of entropy'); return CREATED; },
  wordlist: [],
  // Read when MobileWallet loads (see guide-modules.check.js): offline, nothing answers.
  __guideEndpoint: live ? undefined : OFFLINE,
});

const sdk = await import('../../dist/react-native/index.js');
const load = name => import(pathToFileURL(join(compiled, `${name}.mjs`)).href);
const { MobileWallet } = await load('MobileWallet');
const { VotingSession } = await load('VotingSession');
const { ForegroundWallet } = await load('ForegroundWallet');
const nativeWallet = (path, encryptionKey, endpoint = OFFLINE) => sdk.createWalletClient(endpoint, {
  network: 'testnet', storage: { kind: 'native-filesystem', path, encryptionKey },
  proving: sdk.nativeProving({ directory: join(path, '..', 'zcash-params') }), // required on React Native; never loaded here
});
/** The wallet's directory and locks are free: another client opens it. */
async function released(path, key) {
  try { await (await nativeWallet(path, key)).close(); return true; } catch (error) { return error.code; }
}
/** Imports PHRASE's first account into the wallet at `path`, as an earlier run would have. */
async function importAccount(path, key) {
  const wallet = await nativeWallet(path, key);
  try {
    const { signer } = await wallet.accounts.import({ mnemonic: encode(PHRASE), accountIndex: sdk.accountIndex(0), birthday: 'fullScan' });
    await signer.dispose();
  } finally { await wallet.close(); }
}
const outcome = result => result.kind === 'failed' ? { kind: result.kind, code: result.code } : result;
const fromHex = hex => Uint8Array.from(hex.match(/../g), b => parseInt(b, 16));
const results = {};

try {
  if (live) {
    // MobileWallet on testnet, at its own endpoint.
    results.live = {};
    for (const kind of ['restored', 'created']) {
      const directory = fresh(`live-${kind}`), states = [];
      const wallet = new MobileWallet(directory, state => states.push(state));
      await wallet.start();
      check(states.at(-1).kind === 'needs-account', `${kind}: ${JSON.stringify(states)}`);
      if (kind === 'restored') await wallet.restoreAccount(PHRASE, { date: new Date(Date.now() - 2 * 86_400_000) });
      else check(await wallet.createAccount(async phrase => phrase === CREATED), 'backup confirmed');
      // 'synced' also waits for transaction enhancement, which the next block can leave pending.
      await until(() => states.at(-1).kind === 'synced' || states.at(-1).kind === 'error', `${kind}: sync`, 1800000);
      // An account made at the tip has a balance once a block after its birthday is scanned.
      let balance = await wallet.balance();
      for (const deadline = Date.now() + 600000; balance === null && Date.now() < deadline; balance = await wallet.balance()) {
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
      const entry = { synced: states.some(state => state.kind === 'synced'), address: await wallet.receive(), balance };
      if (kind === 'restored') entry.send = outcome(await wallet.send(entry.address, '20000000', 'live-send'));
      await wallet.stop();
      results.live[kind] = entry;
    }
  } else {
    // ForegroundWallet (platforms.md).
    {
      const path = join(fresh('foreground'), 'wallet'), key = new Uint8Array(32).fill(5);
      const failures = [];
      let keepAlive = 0;
      AppState.currentState = 'active';
      const foreground = new ForegroundWallet(() => nativeWallet(path, key), () => {}, error => failures.push(error),
        async work => { keepAlive++; await work(); });
      await until(() => foreground.current || failures.length, 'opened');
      if (failures.length) throw failures[0];
      const first = foreground.current;
      AppState.emit('inactive');
      await tick();
      const inactiveKeptOpen = foreground.current === first;
      AppState.emit('background');
      await foreground.transition;
      const closedInBackground = foreground.current === undefined;
      const filesReleased = await released(path, key);
      AppState.emit('active');
      await until(() => foreground.current, 'reopened');
      const reopened = foreground.current !== first;
      // Back to the app before the close has finished: the open waits for it.
      AppState.emit('background');
      AppState.emit('active');
      await foreground.transition;
      const quickReturn = foreground.current !== undefined;
      await foreground.dispose();
      results.foreground = { opened: !!first, inactiveKeptOpen, closedInBackground, keepAlive, filesReleased, reopened,
        quickReturn, disposed: foreground.current === undefined && AppState.listeners.size === 0,
        storageBusy: failures.filter(error => error.code === 'STORAGE_BUSY').length };
    }

    // MobileWallet (react-native-wallet.md), offline.
    {
      const directory = fresh('mobile'), path = join(directory, 'wallet'), aside = join(directory, 'wallet-unreadable');
      const states = [];
      const report = state => states.push(state);
      const kinds = from => states.slice(from).map(state => state.kind);
      const codeOf = async work => { try { await work(); return 'resolved'; } catch (error) { return error.code; } };
      globalThis.__guideSendFaults = [];
      // A first run: a new key, an empty wallet. Creating and restoring both need the network for a birthday.
      const firstRun = new MobileWallet(directory, report);
      await firstRun.start();
      const stored = SecureStore.items.get('zcash.storage-key');
      const first = { states: kinds(0), keyHex: /^[0-9a-f]{64}$/.test(stored.value) ? 64 : stored.value,
        keyClass: keyClass(stored.options), walletCreated: existsSync(join(path, 'wallet.db')),
        createOffline: await codeOf(() => firstRun.createAccount(async () => true)),
        restoreOffline: await codeOf(() => firstRun.restoreAccount(PHRASE, { date: new Date(Date.now() - 30 * 86_400_000) })) };
      await firstRun.stop();

      // Before the first unlock the key's read rejects: "try later", the wallet stays where it is.
      SecureStore.locked = true;
      let from = states.length;
      const locked = new MobileWallet(directory, report);
      await locked.start();
      SecureStore.locked = false;
      first.locked = { states: kinds(from), walletKept: existsSync(join(path, 'wallet.db')) && !existsSync(aside),
        keyKept: SecureStore.items.get('zcash.storage-key').value === stored.value };
      await locked.stop();

      // The key is lost (say, the app's data came back without its Keychain): the wallet is set aside.
      // A send stored for it belongs to a wallet that is gone: listed as lost, cleared, never resumed.
      SecureStore.items.delete('zcash.storage-key');
      AsyncStorage.items.set('zcash.pending-sends', JSON.stringify({ 'payment-0': { requestId: 'payment-0', to: TESTNET_TADDR, zec: '0.001' } }));
      from = states.length;
      const recovery = new MobileWallet(directory, report);
      await recovery.start();
      const setAside = existsSync(aside) ? readdirSync(aside) : [];
      first.lost = { states: kinds(from), setAside: setAside.length,
        lostSends: recovery.inFlight?.lost.map(send => send.requestId), resumable: recovery.inFlight?.sends.length,
        storedAfter: Object.keys(storedSends()).length,
        journalKept: setAside.length === 1 && existsSync(join(aside, setAside[0], 'wallet.db')),
        newWallet: existsSync(join(path, 'wallet.db')),
        newKey: SecureStore.items.get('zcash.storage-key')?.value !== stored.value };
      recovery.discardUnreadableWallets();
      first.lost.discarded = !existsSync(aside);
      await recovery.stop();
      results.wallet = { first };

      // An account from an earlier run, and its phrase behind biometrics.
      const key = fromHex(SecureStore.items.get('zcash.storage-key').value);
      await importAccount(path, key);
      await SecureStore.setItemAsync('zcash.mnemonic', PHRASE,
        { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY, requireAuthentication: true });
      states.length = 0;
      const wallet = new MobileWallet(directory, report);
      await wallet.start();
      // Open with its account: following sync, never asking for an account or a recovery.
      const account = { opened: wallet.current !== null
        && !states.some(state => state.kind === 'needs-account' || state.kind === 'needs-recovery') };
      account.receive = await codeOf(() => wallet.receive()); // needs a sync first
      const address = TESTNET_TADDR;
      account.balance = await wallet.balance();
      // A restored account's balance (seam): legacy Orchard counts in total, never in spendable,
      // and neither do Sapling, transparent or pending Ironwood funds under the default policy.
      const buckets = (total, spendable = total) => ({ total, spendable, locked: 0n, changePendingConfirmation: 0n,
        pendingSpendability: total - spendable, uneconomic: 0n });
      const restored = legacy => {
        const total = 300000n + 50000n + 25000n + (legacy ? 1875000n : 0n);
        return { total, uneconomic: 0n, observedTotal: total,
          transparent: { regular: buckets(25000n), coinbase: buckets(0n) }, sapling: buckets(50000n),
          ironwood: buckets(300000n, 200000n),
          unsupportedLegacy: legacy ? { kind: 'legacyOrchard', balance: buckets(1875000n) } : null };
      };
      account.balances = [];
      for (const legacy of [true, false]) {
        globalThis.__guideBalance = balance => ({ ...balance, amounts: restored(legacy) });
        account.balances.push(await wallet.balance());
      }
      globalThis.__guideBalance = undefined;
      SecureStore.answer = 'cancel';
      account.cancelled = await wallet.send(address, '0.001', 'payment-1');
      SecureStore.answer = 'accept';
      account.send = outcome(await wallet.send(address, '0.001', 'payment-1'));
      account.paramsDownloaded = existsSync(join(directory, 'zcash-params'));
      account.prompts = SecureStore.prompts;
      AppState.emit('inactive');
      await tick();
      account.inactiveKeptOpen = states.at(-1).kind !== 'closed';
      AppState.emit('background');
      await wallet.queue;
      account.closedInBackground = states.at(-1).kind === 'closed' && wallet.current === null;
      account.filesReleased = await released(path, key);
      // A new fingerprint or face while the app was away.
      SecureStore.changeBiometrics();
      const reopenedAt = states.length;
      AppState.emit('active');
      await wallet.queue;
      account.reopenedWithAccount = states.slice(reopenedAt).some(state => state.kind === 'opening')
        && !states.slice(reopenedAt).some(state => state.kind === 'needs-account');
      account.afterBiometricChange = await wallet.send(address, '0.001', 'payment-1');
      try { await wallet.relinkMnemonic(OTHER); account.relinkWrong = 'relinked'; } catch (error) { account.relinkWrong = error.code; }
      SecureStore.log.length = 0;
      await wallet.relinkMnemonic(PHRASE);
      const item = SecureStore.items.get('zcash.mnemonic');
      account.relink = { deletedFirst: SecureStore.log.join() === 'delete zcash.mnemonic,set zcash.mnemonic',
        requireAuthentication: item.options.requireAuthentication, valid: item.valid && item.value === PHRASE };
      const prompts = SecureStore.prompts;
      account.sendAfterRelink = outcome(await wallet.send(address, '0.001', 'payment-1'));
      account.promptsAfterRelink = SecureStore.prompts - prompts;

      // Final results (cancelled, failed before signing) left nothing stored.
      account.storedAfterFinal = Object.keys(storedSends()).length;
      // The wallet's record of payments by idempotencyKey, as wallet.send keeps it: the same key is
      // the same operation, never a second payment. `storedFirst`: the send was stored before the call.
      const payments = new Map(), storedFirst = [];
      const pay = confirm => async input => {
        storedFirst.push(storedSends()[input.idempotencyKey]?.to === input.to);
        if (!payments.has(input.idempotencyKey)) payments.set(input.idempotencyKey, `op-${payments.size + 1}`);
        return { operationId: payments.get(input.idempotencyKey), wait: async () => {
          if (!confirm) throw Object.assign(Error('wait timed out'), { code: 'TIMEOUT' });
          return { transactions: [{ txid: 'tx-1' }] };
        } };
      };
      // Signed and handed to the wallet, then the wait for confirmation gives up: pending, never failed.
      let sent;
      globalThis.__guideSendFaults.push(input => { sent = input; return pay(false)(input); });
      account.pending = await wallet.send(address, '0.001', 'payment-2');
      account.pendingKey = sent?.idempotencyKey;
      const { to: storedTo, ...pendingEntry } = storedSends()['payment-2'] ?? {};
      account.pendingStored = { ...pendingEntry, sameTo: storedTo === address };
      // A wallet invalidated under the module (every call then fails CLOSED): reopened once per foreground.
      const opened = wallet.current;
      from = states.length;
      globalThis.__guideSendFaults.push(async () => { throw Object.assign(Error('closed'), { code: 'CLOSED' }); });
      account.invalidated = await wallet.send(address, '0.001', 'payment-3');
      await wallet.queue;
      const reopenStates = kinds(from);
      account.reopen = { states: reopenStates.slice(0, 2), reopened: wallet.current !== null && wallet.current !== opened };
      from = states.length;
      globalThis.__guideSendFaults.push(async () => { throw Object.assign(Error('closed'), { code: 'CLOSED' }); });
      account.invalidatedAgain = await wallet.send(address, '0.001', 'payment-3');
      await wallet.queue;
      account.reopen.again = kinds(from).includes('opening');
      await wallet.stop();
      account.stopped = states.at(-1).kind;
      account.storageBusy = states.filter(state => state.code === 'STORAGE_BUSY').length;
      results.wallet.account = account;

      // The app is killed and launched again: a new module, the same wallet and AsyncStorage. The open
      // finds the pending and paused sends, and the wallet's unresolved operations (none: the
      // seam's payments are not in the wallet). Finishing one with its requestId pays once.
      const relaunched = new MobileWallet(directory, report);
      await relaunched.start();
      const found = relaunched.inFlight;
      const resumable = found?.sends.find(send => send.requestId === 'payment-2');
      const relaunch = { sends: found?.sends.map(send => send.requestId).sort(), operations: found?.operations.length,
        lost: found?.lost.length, operationId: resumable?.operationId };
      globalThis.__guideSendFaults.push(pay(true));
      relaunch.resumed = await relaunched.send(resumable.to, resumable.zec, resumable.requestId);
      relaunch.payments = payments.size;
      relaunch.storedFirst = storedFirst;
      relaunch.storedAfter = Object.keys(storedSends()).sort();
      relaunch.sendsAfter = relaunched.inFlight?.sends.map(send => send.requestId);
      await relaunched.stop();
      results.wallet.relaunch = relaunch;
      AsyncStorage.items.clear();
      globalThis.__guideSendFaults = undefined;
    }

    // VotingSession (voting.md) on MobileWallet's wallet, offline: Valar's staging round, served locally.
    {
      const directory = fresh('voting');
      await importAccount(join(directory, 'wallet'), fromHex(SecureStore.items.get('zcash.storage-key').value));
      globalThis.__guideVotingFetch = votingFetch;
      const statuses = [], states = [];
      AppState.currentState = 'active';
      const mobileWallet = new MobileWallet(directory, state => states.push(state));
      await mobileWallet.start();
      // Voting cannot fetch its configs at first: it says so, and opens once they can be fetched.
      votingOnline = false;
      // The example's own loadMnemonic reads the phrase as MobileWallet stores it (#424): asked only when a
      // delegation needs a signer token or the hotkey's cached copy is gone (#347).
      SecureStore.items.delete('zcash.mnemonic');
      await SecureStore.setItemAsync('zcash.mnemonic', PHRASE,
        { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY, requireAuthentication: true });
      const prompts = SecureStore.prompts;
      const session = await VotingSession.start(mobileWallet, OFFLINE, text => statuses.push(text));
      try {
        const failedOpen = session.open.voting;
        await until(() => statuses.length > 0, 'voting fails to open');
        const openOffline = statuses.at(-1);
        const round = JSON.parse(new TextDecoder().decode(openRound())).round;
        const choices = round.proposals.map(p => ({ proposalId: p.id, option: 0 }));
        await session.vote(ROUND_ID, choices);
        const voteOffline = statuses.at(-1);
        votingOnline = true;
        await until(() => session.open?.voting !== failedOpen, 'voting opens again', 60000);
        await session.open.voting;
        const sharedWallet = session.open.wallet === mobileWallet.current;
        statuses.length = 0;
        // The ballot is recorded, then the light client's getTreeState fails offline: a ZcashError
        // TRANSPORT_ERROR, shown as offline like voting's own.
        await session.vote(ROUND_ID, choices);
        const rounds = JSON.parse(SecureStore.items.get('voting-rounds.main')?.value ?? '[]');
        const ballotStatus = statuses.at(-1);
        // The wallet closes in the background, voting first; back in the foreground both open, and the round resumes.
        AppState.emit('background');
        await mobileWallet.queue;
        const closedWithWallet = session.open === null && mobileWallet.current === null;
        statuses.length = 0;
        AppState.emit('active');
        // Progress statuses ('… proposals cast', 'Proving…') can come first: wait for the run's own outcome.
        const settled = () => statuses.filter(text => !text.endsWith(' proposals cast') && !text.startsWith('Proving'));
        await until(() => settled().length > 0, 'resume');
        // The resume derived the round's hotkey (deriveHotkey) and cached it, keyed by wallet, account and round.
        const joined = rounds.find(r => r.roundId === ROUND_ID);
        const hotkey = SecureStore.items.get(`voting-hotkey.main.${joined?.accountId}.${ROUND_ID}`);
        results.voting = { openOffline, voteOffline, sharedWallet, hotkeyClass: keyClass(hotkey?.options),
          hotkeyBytes: hotkey ? hotkey.value.length / 2 : 0, mnemonicPrompts: SecureStore.prompts - prompts,
          remembered: !!joined && joined.voteEndTime === round.vote_end_time, ballotStatus, closedWithWallet, resumed: settled().at(-1),
          reopenedShared: session.open?.wallet === mobileWallet.current,
          storageBusy: states.filter(state => state.code === 'STORAGE_BUSY').length };
      } finally {
        await session.close();
        await mobileWallet.stop();
        globalThis.__guideVotingFetch = undefined;
      }
      results.voting.closed = AppState.listeners.size === 0 && mobileWallet.current === null;
    }

    // openWallet (upgrading.md): last, since loading the other revision's SDK replaces the
    // globals this one installed.
    {
      const directory = fresh('upgrade'), path = join(directory, 'wallet'), params = join(directory, 'zcash-params');
      const key = randomBytes(32);
      const { openWallet } = await load('openWallet');
      const kind = async (open, at = path) => {
        const opened = await open(OFFLINE, at, Uint8Array.from(key), params);
        if (opened.kind === 'open') await opened.wallet.close();
        return opened.kind;
      };
      // An encrypted wallet: upgrade-scenario.mjs covers MIGRATION_REQUIRED on a plain one.
      const opened = await kind(openWallet);
      const reopened = await kind(openWallet);
      const other = await load('openWalletOtherRevision');
      results.upgrade = { opened, reopened, otherRevision: await kind(other.openWallet, join(directory, 'other')) };
    }
  }
  console.log(JSON.stringify(results));
} finally {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  globalThis.__zakuraNativeClose?.();
}
