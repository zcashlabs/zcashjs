// Runs in the page (see opfs-encryption.check.js): encrypted browser-opfs wallets (#33).
export async function run() {
  const sdk = await import('/dist/src/index.js');
  const results = {};
  const name = `opfs-enc-${crypto.randomUUID().slice(0, 8)}`, plain = `${name}-plain`;
  const key = new Uint8Array(32).fill(7), other = new Uint8Array(32).fill(8);
  const open = (storageName, encryptionKey) => sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet',
    storage: { kind: 'browser-opfs', name: storageName, ...(encryptionKey ? { encryptionKey: encryptionKey.slice() } : {}) } });
  const code = async promise => { try { const w = await promise; await w.close(); return 'opened'; } catch (e) { return e.code ?? String(e); } };
  try {
    results.first = await code(open(name, key));
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(name);
    const header = new Uint8Array(await (await (await directory.getFileHandle('wallet.db')).getFile()).slice(0, 8).arrayBuffer());
    results.header = new TextDecoder().decode(header);
    results.wrongKey = await code(open(name, other));
    results.noKey = await code(open(name));
    results.again = await code(open(name, key));
    results.plainFirst = await code(open(plain));
    results.plainWithKey = await code(open(plain, key));
  } finally {
    const root = await navigator.storage.getDirectory();
    for (const entry of [name, plain]) await root.removeEntry(entry, { recursive: true }).catch(() => {});
  }
  return results;
}
