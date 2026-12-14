// NU8 device checks (#453): version-3 network documents and the testnet preset's NU8
// height in native consensus, a durable wallet bound to its exact document, the Bonsai
// paths that need no server, and storage and proving-file calls that leave the JS thread
// free. Synthetic data only; nothing here reaches a network.
const check = (ok, label) => { if (!ok) throw new Error(label); };
async function rejects(promise, code) {
  try { await promise; } catch (error) { check(error.code === code, `${code} expected, got ${error.code} ${error.message}`); return error; }
  throw new Error(`${code} expected`);
}
const NU7 = 0x77190ad9, NU8 = 0x42e13092;
// A synthetic phrase (the BIP39 test vector); never a real wallet's.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const schedule = { encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1, Nu5: 1,
  Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 10, Nu8: 20 };

// Timer ticks while `work` is pending: a native call that blocked the JS thread would
// hold every tick back until it returned. React Native pauses timers while the app is not
// in the foreground (a locked device), so then only the synchronous part is timed.
async function offThread(work, timers) {
  if (!timers) { const start = Date.now(); const pending = work(); const sync = Date.now() - start; await pending; return { ms: Date.now() - start, sync }; }
  let last = Date.now(), gap = 0, ticks = 0;
  const timer = setInterval(() => { const now = Date.now(); gap = Math.max(gap, now - last); last = now; ticks++; }, 5);
  const start = Date.now();
  try { await work(); } finally { clearInterval(timer); }
  gap = Math.max(gap, Date.now() - last);
  return { ms: Date.now() - start, ticks, gap };
}

export async function nu8Checks(zcash, directory, log, ufvk, { timers = true } = {}) {
  const paused = probe => probe.sync !== undefined;
  const responsive = probe => paused(probe) ? probe.sync < 100 : probe.ticks > 0 && probe.gap < 1000;
  // Version 3 documents reach native consensus with NU8 at exactly its height.
  const encoded = zcash.encodeNetworkParameters(schedule);
  check(encoded.parametersFormat === 'zcash-js-network/3', 'version-3 document');
  const definition = { identity: 'example-nu8', genesisHash: '04'.repeat(32), ...encoded };
  const network = await zcash.defineNetwork(definition);
  check(zcash.getConsensusContext({ network, targetHeight: 19 }).branchId === NU7, 'NU7 before NU8');
  check(zcash.getConsensusContext({ network, targetHeight: 20 }).branchId === NU8, 'NU8 at its height');
  const { Nu8: _omitted, ...v2 } = schedule;
  check(zcash.encodeNetworkParameters(v2).parametersFormat === 'zcash-js-network/2', 'no Nu8 keeps version 2');
  check((() => { try { zcash.encodeNetworkParameters({ ...schedule, Nu8: 9 }); } catch (e) { return e.code === 'INVALID_ARGUMENT'; } })(),
    'NU8 before NU7 refused');
  await rejects(zcash.defineNetwork({ ...definition, parametersFormat: 'zcash-js-network/2' }), 'INVALID_ARGUMENT');
  log('NU8 network document (version 3): ok');

  const proving = zcash.nativeProving({ directory: `${directory}/zcash-params` });
  // The built-in testnet preset activates NU8 at 4726000.
  const testnet = await zcash.createWalletClient('http://127.0.0.1:1', { network: 'testnet', storage: { kind: 'memory' }, proving });
  try {
    check(zcash.getConsensusContext({ network: testnet.network, targetHeight: 4725999 }).branchId === NU7, 'testnet NU7 at 4725999');
    check(zcash.getConsensusContext({ network: testnet.network, targetHeight: 4726000 }).branchId === NU8, 'testnet NU8 at 4726000');
  } finally { await testnet.close(); }
  log('Testnet preset NU8 at 4726000: ok');

  // A durable wallet keeps its exact document: another schedule, or the same one without
  // NU8, is a different network and is refused.
  const path = `${directory}/zcash-example-nu8-${Date.now()}`;
  const key = new Uint8Array(32).fill(9);
  const open = (definitionUsed = definition) => zcash.createWalletClient('http://127.0.0.1:1', {
    network: definitionUsed, storage: { kind: 'native-filesystem', path, encryptionKey: key }, proving,
  });
  const mnemonic = () => new TextEncoder().encode(PHRASE);
  let imported, viewing;
  // The probe itself: an idle wait sees its ticks.
  if (timers) {
    const idle = await offThread(() => new Promise(resolve => setTimeout(resolve, 300)), true);
    check(idle.ticks > 0, `the tick probe sees no timers (${JSON.stringify(idle)})`);
  } else log('Timers paused (app not in the foreground): timing only the synchronous part of native calls');
  const storage = await offThread(async () => {
    const wallet = await open();
    try {
      const created = await wallet.accounts.import({ mnemonic: mnemonic(), accountIndex: 0, birthday: 'fullScan' });
      await created.signer.dispose();
      imported = created.account;
      viewing = await wallet.accounts.import({ viewingKey: ufvk, birthday: 'fullScan', viewOnly: true });
    } finally { await wallet.close(); }
  }, timers);
  check(responsive(storage), `storage calls blocked the JS thread (${JSON.stringify(storage)})`);
  await rejects(open({ ...definition, ...zcash.encodeNetworkParameters({ ...schedule, Nu8: 21 }) }), 'NETWORK_MISMATCH');
  await rejects(open({ ...definition, ...zcash.encodeNetworkParameters(v2) }), 'NETWORK_MISMATCH');
  await rejects(open({ ...definition, genesisHash: '05'.repeat(32) }), 'NETWORK_MISMATCH');
  const wallet = await open();
  try {
    const accounts = await wallet.accounts.list();
    check(accounts.some(account => account.id === imported.id), 'account persisted under the NU8 document');
    log(`NU8 wallet create/open and network binding: ok (storage ${storage.ms} ms, longest JS pause ${storage.gap ?? `${storage.sync} (sync)`} ms)`);

    // Bonsai without a server: nothing discovered yet, unknown payments, restored phrases
    // and viewing keys are refused by the native core.
    const accountId = imported.id;
    const state = await wallet.bonsai.read({ accountId });
    check(state.balance === null && state.history.length === 0, 'no Bonsai receipts before discovery');
    await rejects(wallet.addresses.bonsai({ accountId, mnemonic: mnemonic() }), 'SYNC_REQUIRED');
    await rejects(wallet.addresses.bonsai({ accountId: viewing.id, mnemonic: mnemonic() }), 'SIGNER_CAPABILITY_MISMATCH');
    const unknown = '00000000-0000-4000-8000-0000000000aa';
    await rejects(wallet.bonsai.exportPczt({ paymentId: unknown }), 'NOT_FOUND');
    check((await wallet.bonsai.cancel({ paymentId: unknown })).cancelled === false, 'nothing to cancel for an unknown payment');
    await rejects(wallet.bonsai.read({ accountId: 7 }), 'INVALID_ARGUMENT');
    log('Bonsai without a server: ok');
  } finally { await wallet.close(); }

  // Proving files: a download that fails verification writes nothing, and the native
  // hashing and file writes leave the JS thread free.
  const params = `${directory}/zcash-nu8-params-${Date.now()}`;
  const body = new Uint8Array(8 << 20).fill(1);
  const fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => {
    let at = 0;
    return { async read() { if (at >= body.length) return { done: true }; const chunk = body.subarray(at, at + (1 << 20)); at += chunk.length; return { done: false, value: chunk }; },
      async cancel() {} };
  } } });
  let failure;
  const files = await offThread(async () => {
    failure = await rejects(zcash.downloadProvingParameters({ directory: params, fetch }), 'ASSET_INTEGRITY');
  }, timers);
  check(failure && responsive(files), `proving-file calls blocked the JS thread (${JSON.stringify(files)})`);
  log(`Proving files verified off the JS thread: ok (${files.ms} ms, longest JS pause ${files.gap ?? `${files.sync} (sync)`} ms)`);
}
