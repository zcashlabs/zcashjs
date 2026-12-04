// Upgrade safety (#336), inside the simulated React Native environment against the actual
// native library: JavaScript from another native revision (an over-the-air update that
// changed the SDK) is refused with its own detail, and a wallet database written by a
// newer schema is refused with MIGRATION_REQUIRED and left byte for byte unchanged.
// Stateless calls such as defineNetwork refuse the other revision too (#424).
import './hermes-environment.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const results = {};
const outcome = async promise => {
  try { await (await promise).close(); return 'opened'; } catch (error) {
    return { code: error.code, ...(error.detail ? { detail: error.detail } : {}) };
  }
};
const bundle = fileURLToPath(new URL('../../dist/react-native/index.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'zcash-rn-upgrade-'));
try {
  // The same bundle built for another revision of the native library.
  const source = readFileSync(bundle, 'utf8');
  const pinned = /expectedNativeRevision = "([a-f0-9]{40})"/.exec(source);
  if (!pinned) throw Error('the bundle pins no native revision');
  const other = join(root, 'other-revision.js');
  // The bundler inlines the revision where it is compared: replace every copy.
  writeFileSync(other, source.replaceAll(`"${pinned[1]}"`, `"${'0'.repeat(40)}"`));
  // Every React Native wallet names its proving parameter files (#330); none of these proves.
  const proving = sdk => sdk.nativeProving({ directory: join(root, 'zcash-params') });
  const mismatched = await import(other);
  // Stateless calls check the revision too, when their bindings load (#424), and keep failing.
  const refused = async call => {
    try { await call(); return 'accepted'; } catch (error) {
      return { code: error.code, ...(error.detail ? { detail: error.detail } : {}) };
    }
  };
  results.stateless = [await refused(() => mismatched.defineNetwork('testnet')),
    await refused(() => mismatched.defineNetwork('mainnet'))];
  results.otherRevision = await outcome(mismatched.createWalletClient('http://127.0.0.1:1',
    { network: 'testnet', storage: { kind: 'memory' }, proving: proving(mismatched) }));

  const sdk = await import(bundle);
  const path = join(root, 'wallet');
  const open = () => sdk.createWalletClient('http://127.0.0.1:1',
    { network: 'testnet', storage: { kind: 'native-filesystem', path }, proving: proving(sdk) });
  results.fresh = await outcome(open());
  const file = join(path, 'wallet.db');
  const original = readFileSync(file);
  // What a newer SDK version leaves behind: a migration, or a table, this version does not know.
  const newer = {
    migration: 'INSERT INTO schemer_migrations(id) VALUES (randomblob(16))',
    table: 'CREATE TABLE ext_wallet_future(id INTEGER PRIMARY KEY)',
  };
  results.newer = {};
  for (const [kind, sql] of Object.entries(newer)) {
    const db = new DatabaseSync(file);
    db.exec(sql);
    db.close();
    const written = readFileSync(file);
    const code = await outcome(open());
    results.newer[kind] = { ...code, unchanged: Buffer.compare(written, readFileSync(file)) === 0 };
    writeFileSync(file, original);
  }
  results.reopened = await outcome(open());
  console.log(JSON.stringify(results));
} finally {
  rmSync(root, { recursive: true, force: true });
  globalThis.__zakuraNativeClose?.();
}
