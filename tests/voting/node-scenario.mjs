// The voting package on Node: the SDK's Node build with the wallet on the voting
// engine (wasm32-wasip1-threads, @zcashlabs/zcash.js-voting/engine), fetch serving
// Valar's staging config and a staging round (bindings/crates/voting/tests/fixtures).
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const check = (ok, label) => { if (!ok) throw Error(label); };
const fixtures = new URL('../../bindings/crates/voting/tests/fixtures/', import.meta.url);
const fixture = name => new Uint8Array(readFileSync(new URL(name, fixtures)));
const SOURCE = 'https://voting.valargroup.dev/stage/static-voting-config.json?checksum=sha256:046758f8d1f1a74c7ea63461fd77101930c5df5817b74453ed81895c26bf988f';
const ROUND_ID = 'feb05137d34830ee7af826965b187bab1ee427f1db7af99df9bfade66331a72d';
// The staging round has been tallied; served as still open (the chain's status and end time are not
// signed), so the flow can record a ballot (#212).
const openRound = () => {
  const response = JSON.parse(new TextDecoder().decode(fixture('stage-round.json')));
  Object.assign(response.round, { status: 1, vote_end_time: 4102444800 });
  return new TextEncoder().encode(JSON.stringify(response));
};
// The vote chain's round list: the open round between a tallied copy and one the config never signed (#298).
const roundList = () => {
  const open = JSON.parse(new TextDecoder().decode(openRound())).round;
  const unsigned = { ...open, vote_round_id: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=' };
  return new TextEncoder().encode(JSON.stringify({ rounds: [{ ...open, status: 3 }, unsigned, open] }));
};
const requests = [];
const fetchStub = async url => {
  requests.push(url);
  const body = url.endsWith('/static-voting-config.json') ? fixture('stage-static-voting-config.json')
    : url.endsWith('/dynamic-voting-config.json') ? fixture('stage-dynamic-voting-config.json')
      : url.endsWith(`/shielded-vote/v1/round/${ROUND_ID}`) ? openRound()
        : url.endsWith('/shielded-vote/v1/rounds') ? roundList() : undefined;
  return body ? new Response(body, { status: 200 }) : new Response('not found', { status: 404 });
};

const sdk = await import('../../dist/src/index.js');
const { createVoting } = await import('../../packages/voting/index.js');
const { createEngine } = await import('../../packages/voting/engine/node.js');
// The engine @zcashlabs/zcash.js-voting-engine ships, as its index.js locates it (#391).
const { wasm } = await import('../../packages/voting-engine/index.js');
const root = mkdtempSync(join(tmpdir(), 'zcash-node-voting-'));
const outside = mkdtempSync(join(tmpdir(), 'zcash-node-voting-outside-'));
const engine = await createEngine({ wasm, root });
const results = {};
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
    // No path: voting.db in the encrypted wallet's directory, under the wallet's key.
    const voting = await createVoting(wallet, { engine, config: SOURCE, network: 'testnet', walletId: 'wallet-1', fetch: fetchStub });
    try {
      check(voting.rounds().some(r => r.roundId === ROUND_ID), 'signed round listed');
      const round = await voting.round(ROUND_ID);
      check(round.proposals.length > 0 && round.roundParams.vote_round_id === ROUND_ID, 'round metadata');
      const open = await voting.openRounds();
      check(open.length === 1 && open[0].roundId === ROUND_ID && open[0].round.proposals.length === round.proposals.length,
        'openRounds() lists the open signed round');
      check((await voting.generateHotkey()).secret.length === 64, 'hotkey secret');
      await voting.ballot(ROUND_ID, round.proposals.map(p => ({ proposalId: p.id, option: 0 })));
      const before = requests.length;
      const report = await voting.advance(ROUND_ID);
      results.quiescence = report.quiescence.kind;
      results.driverRequests = requests.length - before;
      results.proposals = round.proposals.length;
    } finally { await voting.close(); }
    let elsewhere;
    try { await createVoting(wallet, { engine, config: SOURCE, network: 'testnet', path: '/voting.db', walletId: 'w', fetch: fetchStub }); }
    catch (error) { elsewhere = error.code; }
    results.encryptedElsewhere = elsewhere;
    // `/..` is `/` inside the engine; a symlink leading out of its root is refused.
    symlinkSync(outside, join(root, 'escape'));
    const plain = await sdk.createWalletClient('http://127.0.0.1:1', { network: 'testnet', runtime: { engine }, storage: { kind: 'native-filesystem', path: '/plain' } });
    let escaped;
    try { await createVoting(plain, { engine, config: SOURCE, network: 'testnet', path: '/escape/voting.db', walletId: 'w', fetch: fetchStub }); }
    catch (error) { escaped = error.code ?? error.message; }
    await plain.close();
    rmSync(join(root, 'escape'));
    results.outsideRoot = escaped;
    results.outsideFiles = readdirSync(outside);
  } finally { await wallet.close(); }
  // A second engine is a second owner: its wallet opens in its own root (#103).
  const root2 = mkdtempSync(join(tmpdir(), 'zcash-node-voting-2-'));
  const engine2 = await createEngine({ wasm, root: root2 });
  try {
    const other = await sdk.createWalletClient('http://127.0.0.1:1', {
      network: 'testnet', runtime: { engine: engine2 }, storage: { kind: 'native-filesystem', path: '/second' },
    });
    await other.close();
    results.secondEngine = { inOwnRoot: readdirSync(root2).includes('second'), inFirstRoot: readdirSync(root).includes('second') };
  } finally {
    await engine2.close();
    rmSync(root2, { recursive: true, force: true });
  }
} finally {
  await engine.close();
  results.files = readdirSync(root).sort();
  results.walletFiles = readdirSync(join(root, 'wallet')).sort();
  results.votingHeader = readFileSync(join(root, 'wallet', 'voting.db')).subarray(0, 9).toString('latin1');
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
}
console.log(JSON.stringify(results));
