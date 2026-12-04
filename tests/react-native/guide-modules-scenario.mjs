// Runs inside the simulated React Native environment (see guide-modules.check.js): the
// guide's MobileWallet, VotingSession and ForegroundWallet, compiled from the markdown, with
// stand-ins for what the app imports (expo-secure-store, expo-crypto, expo-file-system,
// expo/fetch, react-native's AppState, @scure/bip39).
import './hermes-environment.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { ZAKURA_GUIDE_MODULES: compiled, ZAKURA_PROVING_DIR: proving, ZAKURA_GUIDE_LIVE: live } = process.env;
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
  items: new Map(), log: [], prompts: 0, answer: 'accept',
  canUseBiometricAuthentication: () => true,
  async getItemAsync(key) {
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
const keyClass = options => options?.keychainAccessible === SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY
  ? 'after-first-unlock' : String(options?.keychainAccessible);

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

// expo-file-system's Directory, on file:// URIs.
class Directory {
  constructor(...uris) { this.path = decodeURI(uris.join('/').replace(/^file:\/\//, '')); }
  get exists() { return existsSync(this.path); }
  delete() { rmSync(this.path, { recursive: true }); }
}

// expo/fetch, serving the Sapling parameters from the repository's verified copy in 1 MiB chunks.
const expoFetch = async (url, init) => {
  const name = String(url).slice(String(url).lastIndexOf('/') + 1);
  check(/^sapling-(spend|output)\.params$/.test(name), `expo/fetch: unexpected ${url}`);
  const body = readFileSync(join(proving, name));
  let at = 0;
  return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => ({
    async read() {
      if (init?.signal?.aborted) throw Object.assign(Error('aborted'), { name: 'AbortError' });
      if (at >= body.length) return { done: true };
      const chunk = new Uint8Array(body.subarray(at, at + (1 << 20))); at += chunk.length;
      return { done: false, value: chunk };
    },
    async cancel() {},
  }) } };
};

// Valar's staging config and round for voting (as voting-scenario.mjs), served as still open.
const fixtures = new URL('../../bindings/crates/voting/tests/fixtures/', import.meta.url);
const fixture = name => new Uint8Array(readFileSync(new URL(name, fixtures)));
const openRound = () => {
  const response = JSON.parse(new TextDecoder().decode(fixture('stage-round.json')));
  Object.assign(response.round, { status: 1, vote_end_time: 4102444800 });
  return encode(JSON.stringify(response));
};
const votingFetch = async url => {
  const body = url.endsWith('/static-voting-config.json') ? fixture('stage-static-voting-config.json')
    : url.endsWith('/dynamic-voting-config.json') ? fixture('stage-dynamic-voting-config.json')
      : url.endsWith(`/shielded-vote/v1/round/${ROUND_ID}`) ? openRound()
        : url.endsWith('/shielded-vote/v1/rounds') ? encode(JSON.stringify({ rounds: [JSON.parse(new TextDecoder().decode(openRound())).round] }))
          : undefined;
  const bytes = body ?? encode('not found');
  return { ok: !!body, status: body ? 200 : 404, headers: new Map(), arrayBuffer: async () => bytes.slice().buffer };
};

Object.assign(globalThis, {
  SecureStore, AppState, Directory, expoFetch,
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
      await until(() => foreground.current, 'opened');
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
      const directory = fresh('mobile'), path = join(directory, 'wallet');
      // A wallet directory left without its key (say, restored from a backup): removed on the first run.
      mkdirSync(path, { mode: 0o700 });
      writeFileSync(join(path, 'orphan'), '');
      const states = [];
      const report = state => states.push(state);
      const firstRun = new MobileWallet(directory, report);
      await firstRun.start();
      const stored = SecureStore.items.get('zcash.storage-key');
      let restoreOffline;
      try { await firstRun.restoreAccount(PHRASE, { date: new Date(Date.now() - 30 * 86_400_000) }); } catch (error) { restoreOffline = error.code; }
      results.wallet = { first: { states: states.map(state => state.kind), orphanRemoved: !existsSync(join(path, 'orphan')),
        keyHex: /^[0-9a-f]{64}$/.test(stored.value) ? 64 : stored.value, keyClass: keyClass(stored.options), restoreOffline } };
      await firstRun.stop();

      // An account from an earlier run, and its phrase behind biometrics.
      const key = fromHex(stored.value);
      await importAccount(path, key);
      await SecureStore.setItemAsync('zcash.mnemonic', PHRASE,
        { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY, requireAuthentication: true });
      states.length = 0;
      const wallet = new MobileWallet(directory, report);
      await wallet.start();
      const account = {};
      try { account.receive = await wallet.receive(); } catch (error) { account.receive = error.code; } // needs a sync first
      const address = TESTNET_TADDR;
      account.balance = await wallet.balance();
      SecureStore.answer = 'cancel';
      account.cancelled = await wallet.send(address, '0.001', 'payment-1');
      account.paramsDownloaded = readdirSync(join(directory, 'zcash-params')).filter(name => name.endsWith('.params')).length;
      SecureStore.answer = 'accept';
      account.send = outcome(await wallet.send(address, '0.001', 'payment-1'));
      account.prompts = SecureStore.prompts;
      AppState.emit('inactive');
      await tick();
      account.inactiveKeptOpen = states.at(-1).kind !== 'closed';
      AppState.emit('background');
      await wallet.queue;
      account.closedInBackground = states.at(-1).kind === 'closed';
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
      await wallet.stop();
      account.stopped = states.at(-1).kind;
      account.storageBusy = states.filter(state => state.code === 'STORAGE_BUSY').length;
      results.wallet.account = account;
    }

    // VotingSession (voting.md), offline: Valar's staging round, served locally.
    {
      const directory = fresh('voting'), key = new Uint8Array(32).fill(9);
      await importAccount(join(directory, 'wallet'), key);
      const platformFetch = globalThis.fetch;
      globalThis.fetch = votingFetch;
      const statuses = [];
      AppState.currentState = 'active';
      const session = await VotingSession.open(OFFLINE, directory, key, text => statuses.push(text));
      try {
        await tick();
        const resumedEmpty = statuses.length === 0;
        const round = await session.voting.round(ROUND_ID);
        await session.vote(ROUND_ID, round.proposals.map(p => ({ proposalId: p.id, option: 0 })), async () => encode(PHRASE));
        const hotkey = SecureStore.items.get(`voting-hotkey.main.${ROUND_ID}`);
        const rounds = JSON.parse(SecureStore.items.get('voting-rounds.main')?.value ?? '[]');
        const ballotStatus = statuses.at(-1);
        // Back in the foreground: the remembered round resumes from its ballot.
        AppState.emit('active');
        await until(() => statuses.length > 1 && statuses.at(-1) !== ballotStatus, 'resume');
        results.voting = { resumedEmpty, hotkeyClass: keyClass(hotkey?.options), remembered: rounds.includes(ROUND_ID),
          ballotStatus, resumed: statuses.at(-1) };
        AppState.emit('background');
      } finally {
        await session.close();
        globalThis.fetch = platformFetch;
      }
      results.voting.closed = AppState.listeners.size === 0;
    }
  }
  console.log(JSON.stringify(results));
} finally {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  globalThis.__zakuraNativeClose?.();
}
