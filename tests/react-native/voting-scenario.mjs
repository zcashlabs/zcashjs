// Runs inside the simulated React Native environment (see voting.check.js): the
// voting package over the voting build of the native engine, with fetch serving
// Valar's staging config and a staging round (bindings/crates/voting/tests/fixtures).
import './hermes-environment.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  // A minimal response: Node's Response needs MessagePort, which the simulated
  // React Native environment removes.
  const bytes = body ?? new TextEncoder().encode('not found');
  return { ok: !!body, status: body ? 200 : 404, headers: new Map(), arrayBuffer: async () => bytes.slice().buffer };
};

const sdk = await import('../../dist/react-native/index.js');
const { createVoting } = await import('../../packages/voting/index.js');
const directory = mkdtempSync(join(tmpdir(), 'zcash-rn-voting-'));
const results = {};
try {
  const wallet = await sdk.createWalletClient('http://127.0.0.1:1', {
    network: 'testnet', storage: { kind: 'native-filesystem', path: join(directory, 'wallet'), encryptionKey: new Uint8Array(32).fill(7) },
    proving: sdk.nativeProving({ directory: join(directory, 'zcash-params') }),
  });
  try {
    const voting = await createVoting(wallet, { config: SOURCE, network: 'testnet', walletId: 'wallet-1', fetch: fetchStub });
    try {
      check(voting.rounds().some(r => r.roundId === ROUND_ID), 'signed round listed');
      const round = await voting.round(ROUND_ID);
      check(round.proposals.length > 0 && round.roundParams.vote_round_id === ROUND_ID, 'round metadata');
      const open = await voting.openRounds();
      check(open.length === 1 && open[0].roundId === ROUND_ID && open[0].round.proposals.length === round.proposals.length,
        'openRounds() lists the open signed round');
      check((await voting.generateHotkey()).secret.length === 64, 'hotkey secret');
      let refused = false;
      try { await voting.ballot(ROUND_ID, [{ proposalId: 99, option: 0 }]); } catch (error) {
        // The engine's text, naming the proposal, is the cause; the message is fixed (#332).
        refused = !/99/.test(error.message) && /99/.test(error.cause?.message);
      }
      check(refused, 'unknown proposal refused');
      await voting.ballot(ROUND_ID, round.proposals.map(p => ({ proposalId: p.id, option: 0 })));
      const before = requests.length;
      const report = await voting.advance(ROUND_ID);
      results.quiescence = report.quiescence.kind;
      results.driverRequests = requests.length - before;
      results.proposals = round.proposals.length;
    } finally { await voting.close(); }
    let unavailable;
    try { await createVoting({}, { config: SOURCE, network: 'testnet', path: 'x', walletId: 'w' }); } catch (error) { unavailable = error.code; }
    results.withoutEngine = unavailable;
  } finally { await wallet.close(); }
  // What a background task's handler does (#347): a cold open of the wallet and voting on the
  // same directory, no mnemonic and no hotkey, one share pass for the stored round, both closed.
  const background = await sdk.createWalletClient('http://127.0.0.1:1', {
    network: 'testnet', storage: { kind: 'native-filesystem', path: join(directory, 'wallet'), encryptionKey: new Uint8Array(32).fill(7) },
    proving: sdk.nativeProving({ directory: join(directory, 'zcash-params') }), // required on React Native; never loaded here
  });
  try {
    const voting = await createVoting(background, { config: SOURCE, network: 'testnet', walletId: 'wallet-1', fetch: fetchStub });
    try {
      const pass = await voting.trackShares(ROUND_ID);
      results.backgroundPass = { cancelled: pass.cancelled, nextDelay: pass.next_delay_seconds, unconfirmed: pass.unconfirmed_at_entry };
    } finally { await voting.close(); }
  } finally { await background.close(); }
  results.votingHeader = readFileSync(join(directory, 'wallet', 'voting.db')).subarray(0, 9).toString('latin1');
} finally {
  rmSync(directory, { recursive: true, force: true });
  globalThis.__zakuraNativeClose?.();
}
console.log(JSON.stringify(results));
