// Runs in the page (see browser.check.js): the SDK's browser build with the wallet on
// the voting engine (bundled by rolldown, served at /engine/) in workers and OPFS, and fetch serving Valar's staging fixtures.
const check = (ok, label) => { if (!ok) throw Error(label); };
const SOURCE = 'https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f';
const ROUND_ID = 'feb05137d34830ee7af826965b187bab1ee427f1db7af99df9bfade66331a72d';
const FIXTURES = '/bindings/crates/voting/tests/fixtures/';

export async function run() {
  const requests = [];
  const fetchStub = async url => {
    requests.push(url);
    if (url.endsWith(`/shielded-vote/v1/round/${ROUND_ID}`)) {
      // The staging round has been tallied; served as still open (the chain's status and end time
      // are not signed), so the flow can record a ballot (#212).
      const response = await (await fetch(`${FIXTURES}stage-round.json`)).json();
      Object.assign(response.round, { status: 1, vote_end_time: 4102444800 });
      return new Response(JSON.stringify(response));
    }
    const name = url.endsWith('/static-voting-config.json') ? 'stage-static-voting-config.json'
      : url.endsWith('/dynamic-voting-config.json') ? 'stage-dynamic-voting-config.json' : undefined;
    return name ? fetch(FIXTURES + name) : new Response('not found', { status: 404 });
  };
  const sdk = await import('/dist/src/index.js');
  const { createVoting } = await import('/packages/voting/index.js');
  const { createEngine } = await import('/engine/entry.js');
  const directory = `voting-test-${crypto.randomUUID()}`;
  const results = { crossOriginIsolated };
  const engine = await createEngine({ wasm: '/engine.wasm', directory });
  try {
    const wallet = await sdk.createWalletClient('http://127.0.0.1:1', {
      network: 'testnet', runtime: { engine }, storage: { kind: 'native-filesystem', path: '/wallet', encryptionKey: new Uint8Array(32).fill(7) },
    });
    try {
      let busy;
      try {
        await sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', runtime: { engine }, storage: { kind: 'native-filesystem', path: '/wallet', encryptionKey: new Uint8Array(32).fill(7) } });
      } catch (error) { busy = error.code; }
      results.secondOwner = busy;
      const voting = await createVoting(wallet, { engine, config: SOURCE, network: 'testnet', walletId: 'wallet-1', fetch: fetchStub });
      try {
        check(voting.rounds().some(r => r.roundId === ROUND_ID), 'signed round listed');
        const round = await voting.round(ROUND_ID);
        check(round.proposals.length > 0 && round.roundParams.vote_round_id === ROUND_ID, 'round metadata');
        check((await voting.generateHotkey()).secret.length === 64, 'hotkey secret');
        await voting.ballot(ROUND_ID, round.proposals.map(p => ({ proposalId: p.id, option: 0 })));
        const before = requests.length;
        const report = await voting.advance(ROUND_ID);
        results.quiescence = report.quiescence.kind;
        results.driverRequests = requests.length - before;
        results.proposals = round.proposals.length;
      } finally { await voting.close(); }
    } finally { await wallet.close(); }
  } finally {
    await engine.close();
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(directory);
    results.files = [];
    for await (const name of dir.keys()) results.files.push(name);
    results.files.sort();
    const walletDir = await dir.getDirectoryHandle('wallet');
    results.walletFiles = [];
    for await (const name of walletDir.keys()) results.walletFiles.push(name);
    const header = new Uint8Array(await (await (await walletDir.getFileHandle('voting.db')).getFile()).slice(0, 9).arrayBuffer());
    results.votingHeader = String.fromCharCode(...header);
    await root.removeEntry(directory, { recursive: true });
  }
  return results;
}
