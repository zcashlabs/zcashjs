// Runs inside the simulated React Native environment (see simulated.test.js).
import './hermes-environment.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const check = (ok, label) => { if (!ok) throw Error(label); };
const results = {};
const sdk = await import('../../dist/react-native/index.js');
try {
  check(typeof WebAssembly === 'undefined' && globalThis.crypto === undefined, 'simulated platform');
  check(typeof sdk.nativeProving === 'function' && typeof sdk.downloadProvingParameters === 'function', 'react-native exports');

  // Codec parity: the same public-API checks the Node/browser builds run.
  const { viewingChecks } = await import('../sdk/viewing-checks.js');
  const { birthdayChecks } = await import('../sdk/birthday-checks.js');
  const { pcztChecks } = await import('../sdk/pczt-checks.js');
  const { signerChecks } = await import('../sdk/signer-checks.js');
  results.viewing = await viewingChecks(sdk);
  results.birthday = await birthdayChecks(sdk);
  results.pczt = await pcztChecks(sdk);
  results.signer = await signerChecks(sdk);

  // Wallets: memory and durable, encrypted native storage on an owner thread.
  const reject = async (promise, code) => {
    try { await promise; } catch (error) { check(error.code === code, `${code}: ${error.code} ${error.message}`); return error; }
    throw Error(`expected ${code}`);
  };
  // Every React Native wallet names its proving parameter files; none of these proves.
  const proving = sdk.nativeProving({ directory: join(tmpdir(), 'zcash-rn-unused-params') });

  // Without proving a wallet is refused when it is created, not at its first proof, and
  // before it opens storage (#330).
  const required = async (promise, storagePath) => {
    try { await promise; } catch (error) {
      return error.code === 'INVALID_ARGUMENT' && error.detail === 'PROVING_REQUIRED'
        && error.message.includes('nativeProving') && !existsSync(storagePath);
    }
    return false;
  };
  const refusedRoot = mkdtempSync(join(tmpdir(), 'zcash-rn-refused-'));
  try {
    const storage = { kind: 'native-filesystem', path: join(refusedRoot, 'wallet') };
    results.provingRequired = {
      endpoint: await required(sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage }), storage.path),
      options: await required(sdk.createWalletClient({ network: await sdk.defineNetwork('testnet'), storage }), storage.path),
    };
  } finally { rmSync(refusedRoot, { recursive: true, force: true }); }
  const memory = await sdk.createWalletClient('http://127.0.0.1:1', { storage: { kind: 'memory' }, network: 'testnet', proving });
  try {
    check(memory.network.identity === 'zcash-testnet', 'testnet preset');
    check((await memory.accounts.list()).length === 0, 'empty memory wallet');
    // The native engine behind the client, for @zcashlabs/zcash.js-voting: internal, non-enumerable.
    const engine = memory[Symbol.for('@zcashlabs/zcash.js/native-engine')];
    check(Number.isSafeInteger(engine?.runtime) && engine.runtime > 0 && Number.isSafeInteger(engine.generation)
      && engine.generation > 0 && Object.isFrozen(engine), 'native engine handle');
    check(!Object.keys(memory).some(key => key.includes('engine')), 'engine handle is not enumerable');
    await reject(memory.propose({ accountId: 'test', to: 'test', amount: 1n }), 'SYNC_REQUIRED');
    // The default work queue admits 64 calls at once, as a screen mounting many queries
    // makes; the 65th is RESOURCE_LIMIT (#343).
    const calls = Array.from({ length: 65 }, () => memory.accounts.list().then(() => 'resolved', error => error.code));
    const settled = await Promise.all(calls);
    results.queue = { admitted: settled.slice(0, 64).filter(value => value === 'resolved').length, overflow: settled[64] };
  } finally { await memory.close(); }

  const root = mkdtempSync(join(tmpdir(), 'zcash-rn-'));
  const path = join(root, 'wallet');
  const key = new Uint8Array(32).fill(7);
  const { fixture } = await import('../sdk/viewing-fixture.js');
  // The viewing fixture is a regtest key: use its network definition.
  const regtest = { identity: 'rn-regtest', genesisHash: '03'.repeat(32), parametersFormat: 'zcash-js-network/1',
    parameters: new TextEncoder().encode(fixture.parameters) };
  const open = encryptionKey => sdk.createWalletClient('http://127.0.0.1:1', {
    network: regtest, storage: { kind: 'native-filesystem', path, ...(encryptionKey ? { encryptionKey } : {}) }, proving,
  });
  try {
    await reject(sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'node-filesystem', path }, proving }), 'RUNTIME_UNAVAILABLE');
    const first = await open(key);
    let imported;
    try {
      const busy = await reject(open(key), 'STORAGE_BUSY');
      check(busy.retryable === true && busy.recovery === 'none', 'a busy store is retryable (#431)');
      imported = await first.accounts.import({ viewingKey: fixture.ufvk, birthday: 'fullScan' });
    } finally { await first.close(); }
    await reject(open(new Uint8Array(32).fill(8)), 'STORAGE_KEY_MISMATCH');
    await reject(open(undefined), 'STORAGE_KEY_MISMATCH');
    const reopened = await open(key);
    try {
      const accounts = await reopened.accounts.list();
      check(accounts.length === 1 && accounts[0].id === imported.id, 'account persisted across encrypted reopen');
      results.durable = { reopenedAccounts: accounts.length };
    } finally { await reopened.close(); }
    // An existing directory open to other users (0755, as app file APIs create them) is
    // refused with its own detail (#285).
    const shared = join(root, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    try {
      await (await sdk.createWalletClient('http://127.0.0.1:1', { network: regtest, storage: { kind: 'native-filesystem', path: shared }, proving })).close();
      results.unsafeDirectory = 'opened';
    } catch (error) { results.unsafeDirectory = { code: error.code, detail: error.detail }; }
    // A path whose parent is missing, or is a file, is the caller's mistake, not a storage
    // fault (#432): the SDK creates only the wallet directory itself.
    writeFileSync(join(root, 'file'), '');
    results.missingParent = [];
    for (const path of [join(root, 'rel/ative'), join(root, 'file/wallet')]) {
      try {
        await (await sdk.createWalletClient('http://127.0.0.1:1', { network: regtest, storage: { kind: 'native-filesystem', path }, proving })).close();
        results.missingParent.push('opened');
      } catch (error) { results.missingParent.push(error.code); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }

  // Mnemonic signer restoration on the native engine (#110), as on the bundled WASM runtime.
  const restoreRoot = mkdtempSync(join(tmpdir(), 'zcash-rn-restore-'));
  try {
    const restoreOptions = { network: regtest, storage: { kind: 'native-filesystem', path: join(restoreRoot, 'wallet') }, proving };
    // Public BIP39 test vector, never funded.
    const mnemonic = new TextEncoder().encode('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    const passphrase = new TextEncoder().encode('test passphrase');
    let wallet = await sdk.createWalletClient('http://127.0.0.1:1', restoreOptions), accountId;
    try {
      const created = await wallet.accounts.import({ mnemonic, passphrase, accountIndex: 7, birthday: 'fullScan' });
      accountId = created.account.id;
      await created.signer.dispose();
    } finally { await wallet.close(); }
    wallet = await sdk.createWalletClient('http://127.0.0.1:1', restoreOptions);
    try {
      await reject(wallet.accounts.restoreSigner({ accountId, mnemonic }), 'ACCOUNT_KEY_MISMATCH');
      const restored = await wallet.accounts.restoreSigner({ accountId, mnemonic, passphrase });
      results.restoreSigner = typeof restored?.dispose === 'function';
      await restored.dispose();
    } finally { await wallet.close(); }
  } finally { rmSync(restoreRoot, { recursive: true, force: true }); }

  // Proving parameters: missing files are reported without touching JS bytes.
  const empty = mkdtempSync(join(tmpdir(), 'zcash-rn-params-'));
  try {
    const options = sdk.nativeProving({ directory: empty });
    check(options.kind === 'local' && options.assets.length === 2, 'native proving options');
  } finally { rmSync(empty, { recursive: true, force: true }); }

  // The example app's device checks, unchanged.
  const { checks } = await import('../../examples/react-native/checks/index.js');
  const exampleRoot = mkdtempSync(join(tmpdir(), 'zcash-rn-example-'));
  const lines = [];
  try { await checks(sdk, exampleRoot, line => lines.push(line)); } finally { rmSync(exampleRoot, { recursive: true, force: true }); }
  results.example = lines.map(line => line.replace(/ \(.*\)$/, ''));

  console.log(JSON.stringify(results));
} finally {
  globalThis.__zakuraNativeClose?.();
}
