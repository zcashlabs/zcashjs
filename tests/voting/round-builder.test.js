// #95: building a round. The engine calls (anchor, attestation) are tested in Rust
// against zcash_voting's own verifier and the staging chain; this checks the JS steps.
import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { createRoundBuilder } from '../../packages/voting/index.js';

const encoder = new TextEncoder();
const frame = (status, text) => {
  const bytes = encoder.encode(text);
  const out = new Uint8Array(6 + bytes.length);
  out[0] = status; out[1] = 2; new DataView(out.buffer).setUint32(2, bytes.length, true); out.set(bytes, 6);
  return out;
};
const root = { zcash_network: 'test', nullifier_pool: 'ironwood', dataset_version: 2, circuit_root: 'ab'.repeat(32), height: 4559950,
  pir_layout: { pir_depth: 19, tier0_layers: 12, tier1_layers: 7, poly_len: 4096 } };
const fetchRoot = body => async url => {
  assert.equal(url, 'https://pir.example/root');
  return { ok: true, status: 200, arrayBuffer: async () => encoder.encode(JSON.stringify(body)).buffer };
};
// The one string argument of an engine call (see packages/voting encodeArgs).
const arg = bytes => new TextDecoder().decode(bytes.subarray(5, 5 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(1, true)));
const engine = calls => ({ start: async (runtime, name, args) => {
  calls.push(name);
  if (name === 'voting_round_proposals_hash') return frame(0, crypto.createHash('sha256').update(arg(args)).digest('hex'));
  if (name === 'voting_round_anchor') return frame(0, JSON.stringify({ height: 4559950, snapshotBlockhash: 'cd'.repeat(32), ncRoot: 'ef'.repeat(32) }));
  throw Error(name);
} });
// A vote end a day from now, in Unix seconds.
const future = Math.floor(Date.now() / 1000) + 86_400;
const TESTNET = '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38';
const MAINNET = '00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08';
const lightOn = genesisHash => ({ network: { identity: 'fixture', genesisHash },
  getTreeState: async ({ height }) => ({ height, encoded: new Uint8Array([1, 2, 3]) }) });
const light = lightOn(TESTNET);

test('resolveAnchor joins the PIR snapshot with the tree state at its height (#95)', async () => {
  const calls = [];
  const builder = createRoundBuilder({ engine: engine(calls), fetch: fetchRoot(root) });
  const anchor = await builder.resolveAnchor({ pir: 'https://pir.example/', light, network: 'testnet' });
  assert.deepEqual({ ...anchor }, { snapshotHeight: 4559950, snapshotBlockhash: 'cd'.repeat(32), ncRoot: 'ef'.repeat(32),
    nullifierImtRoot: 'ab'.repeat(32), pirLayout: root.pir_layout });
  assert.deepEqual(calls, ['voting_round_anchor']);
  await assert.rejects(createRoundBuilder({ engine: engine([]), fetch: fetchRoot(root) })
    .resolveAnchor({ pir: 'https://pir.example', light, network: 'mainnet' }), { code: 'NETWORK_MISMATCH' });
  await assert.rejects(createRoundBuilder({ engine: engine([]), fetch: fetchRoot({ ...root, nullifier_pool: 'orchard' }) })
    .resolveAnchor({ pir: 'https://pir.example', light, network: 'testnet' }), { code: 'PROTOCOL_MISMATCH' });
  for (const bad of [{ dataset_version: 1 }, { pir_layout: { ...root.pir_layout, poly_len: 0 } }, { pir_layout: undefined }]) {
    await assert.rejects(createRoundBuilder({ engine: engine([]), fetch: fetchRoot({ ...root, ...bad }) })
      .resolveAnchor({ pir: 'https://pir.example', light, network: 'testnet' }), { code: 'PROTOCOL_MISMATCH' }, JSON.stringify(bad));
  }
  await assert.rejects(createRoundBuilder({ engine: engine([]), fetch: fetchRoot({ ...root, height: 1 }) })
    .resolveAnchor({ pir: 'https://pir.example', light, network: 'testnet' }), { code: 'PROTOCOL_MISMATCH' }, 'tree state height mismatch');
});

test('describeRound enforces the ballot rules and hashes the proposals (#95)', async () => {
  const builder = createRoundBuilder({ engine: engine([]), fetch: fetchRoot(root) });
  const anchor = { snapshotHeight: 10, snapshotBlockhash: 'cd'.repeat(32), ncRoot: 'ef'.repeat(32), nullifierImtRoot: 'ab'.repeat(32) };
  const proposals = [
    { id: 1, title: 'Binary', options: [{ index: 0, label: 'Yes' }, { index: 1, label: 'No' }] },
    { id: 2, title: 'Three', options: [{ index: 0, label: 'A' }, { index: 1, label: 'B' }, { index: 2, label: 'C' }] },
  ];
  const description = await builder.describeRound({ anchor, proposals, voteEndTime: future });
  // sha256("1:0=Yes,1=No,|2:0=A,1=B,2=C,|"), computed independently.
  assert.equal(description.proposals_hash, '4aa3f444855b0af255725ecc00af6067cc169881bbc0910fb21c9ed2c975763c');
  assert.equal(description.snapshot_height, 10);
  assert.equal(description.nc_root, 'ef'.repeat(32));
  for (const bad of [
    [{ ...proposals[0], id: 0 }],
    [{ ...proposals[0], options: [{ index: 0, label: 'only' }] }],
    [{ ...proposals[0], options: [{ index: 1, label: 'a' }, { index: 0, label: 'b' }] }],
    [{ ...proposals[0], options: [{ index: 0, label: 'a,b' }, { index: 1, label: 'c' }] }],
    Array.from({ length: 51 }, (_, i) => ({ ...proposals[0], id: i + 1 })),
    [],
  ]) await assert.rejects(builder.describeRound({ anchor, proposals: bad, voteEndTime: future }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(builder.proposeCommand({ descriptionPath: '/tmp/round.json', node: 'https://rpc.example:443', chainId: 'svote-1', from: 'zvote1abc' }).slice(0, 5),
    ['svoted', 'tx', 'vote', 'create-voting-session', '/tmp/round.json']);
  assert.ok(builder.proposeCommand({ descriptionPath: '/r.json', node: 'n', chainId: 'c', from: 'f' }).includes('--dry-run'));
  assert.throws(() => builder.proposeCommand({ descriptionPath: '/r.json; rm', node: 'n', chainId: 'c', from: 'f' }), { code: 'INVALID_ARGUMENT' });
});

test('describeRound refuses a missing anchor or proposal with INVALID_ARGUMENT (#150)', async () => {
  const builder = createRoundBuilder({ engine: engine([]), fetch: fetchRoot(root) });
  const anchor = { snapshotHeight: 10, snapshotBlockhash: 'cd'.repeat(32), ncRoot: 'ef'.repeat(32), nullifierImtRoot: 'ab'.repeat(32) };
  const proposal = { id: 1, title: 'Binary', options: [{ index: 0, label: 'Yes' }, { index: 1, label: 'No' }] };
  await assert.rejects(builder.describeRound({ proposals: [proposal], voteEndTime: future }), { code: 'INVALID_ARGUMENT', message: /anchor/ });
  await assert.rejects(builder.describeRound({ anchor, proposals: [null], voteEndTime: future }), { code: 'INVALID_ARGUMENT', message: /proposal 1/ });
});

test('proposeCommand refuses values svoted would read as flags (#158)', () => {
  const builder = createRoundBuilder({ engine: engine([]), fetch: fetchRoot(root) });
  const args = { descriptionPath: '/r.json', node: 'n', chainId: 'c', from: 'f' };
  for (const field of Object.keys(args)) {
    assert.throws(() => builder.proposeCommand({ ...args, [field]: '--help' }), { code: 'INVALID_ARGUMENT', message: new RegExp(field) });
  }
});

test('the round builder refuses malformed arguments and PIR answers with codes (#198)', async () => {
  const invalid = field => ({ code: 'INVALID_ARGUMENT', message: new RegExp(field) });
  assert.throws(() => createRoundBuilder(null), invalid('options'));
  const html = async () => ({ ok: true, status: 200, arrayBuffer: async () => encoder.encode('<html>busy</html>').buffer });
  await assert.rejects(createRoundBuilder({ engine: engine([]), fetch: html }).resolveAnchor({ pir: 'https://pir.example', light, network: 'testnet' }),
    { code: 'PROTOCOL_MISMATCH', message: /PIR/ });
  const calls = [];
  const builder = createRoundBuilder({ engine: engine(calls), fetch: fetchRoot(root) });
  await assert.rejects(builder.resolveAnchor(null), invalid('args'));
  await assert.rejects(builder.describeRound(null), invalid('args'));
  assert.throws(() => builder.proposeCommand(null), invalid('args'));
  const args = { roundId: 'ab'.repeat(32), eaPk: new Uint8Array(32), layout: root.pir_layout, keyId: 'k', secret: new Uint8Array(32) };
  for (const [field, value] of [['roundId', 7], ['roundId', 'AB'.repeat(32)], ['eaPk', new Uint8Array(31)], ['secret', new Uint8Array(64)],
    ['keyId', ''], ['keyId', 'k'.repeat(129)], ['layout', { pir_depth: 19 }]]) {
    await assert.rejects(builder.attestRound({ ...args, [field]: value }), invalid(field), `${field}: ${value}`);
  }
  assert.deepEqual(calls, []);
});

test('describeRound takes voteEndTime in future Unix seconds; attestRound takes eaPk as base64 or bytes (#214)', async () => {
  const builder = createRoundBuilder({ engine: engine([]), fetch: fetchRoot(root) });
  const anchor = { snapshotHeight: 10, snapshotBlockhash: 'cd'.repeat(32), ncRoot: 'ef'.repeat(32), nullifierImtRoot: 'ab'.repeat(32) };
  const proposals = [{ id: 1, title: 'Binary', options: [{ index: 0, label: 'Yes' }, { index: 1, label: 'No' }] }];
  for (const [voteEndTime, why] of [[Date.now() + 86_400_000, /milliseconds/], [1, /future/], [Math.floor(Date.now() / 1000) - 1, /future/], [1.5, /seconds/]]) {
    await assert.rejects(builder.describeRound({ anchor, proposals, voteEndTime }), { code: 'INVALID_ARGUMENT', message: why }, String(voteEndTime));
  }
  assert.equal((await builder.describeRound({ anchor, proposals, voteEndTime: future })).vote_end_time, future);

  const sent = [];
  const attesting = createRoundBuilder({ engine: { start: async (_runtime, name, args) => {
    assert.equal(name, 'voting_round_attest');
    sent.push(args);
    return frame(0, JSON.stringify({ entry: { auth_version: 2, ea_pk: '', signatures: [] }, publicKey: 'pk' }));
  } }, fetch: fetchRoot(root) });
  const eaPk = crypto.randomBytes(32);
  const args = { roundId: 'ab'.repeat(32), layout: root.pir_layout, keyId: 'k', secret: new Uint8Array(32) };
  await attesting.attestRound({ ...args, eaPk: new Uint8Array(eaPk) });
  await attesting.attestRound({ ...args, eaPk: eaPk.toString('base64') });
  assert.deepEqual(sent[0], sent[1]);
  for (const bad of ['not base64!', crypto.randomBytes(31).toString('base64'), 'abc']) {
    await assert.rejects(attesting.attestRound({ ...args, eaPk: bad }), { code: 'INVALID_ARGUMENT', message: /eaPk/ }, bad);
  }
});

test('resolveAnchor refuses a light client on another network before reading anything (#455 I13)', async () => {
  for (const [label, client, network] of [['mainnet light, testnet round', lightOn(MAINNET), 'testnet'],
    ['testnet light, mainnet round', lightOn(TESTNET), 'mainnet'], ['custom light, mainnet round', lightOn('11'.repeat(32)), 'mainnet'],
    ['custom light, testnet round', lightOn('11'.repeat(32)), 'testnet'], ['testnet light, regtest round', lightOn(TESTNET), 'regtest']]) {
    const calls = [];
    let fetched = false, read = false;
    const fetch = async url => { fetched = true; return fetchRoot({ ...root, zcash_network: network === 'mainnet' ? 'main' : 'test' })(url); };
    const watched = { ...client, getTreeState: async args => { read = true; return client.getTreeState(args); } };
    await assert.rejects(createRoundBuilder({ engine: engine(calls), fetch })
      .resolveAnchor({ pir: 'https://pir.example', light: watched, network }), { code: 'NETWORK_MISMATCH' }, label);
    assert.deepEqual([fetched, read, calls], [false, false, []], label);
  }
});

test('resolveAnchor takes a custom-network light client for a regtest round only (#455 I13)', async () => {
  const anchor = await createRoundBuilder({ engine: engine([]), fetch: fetchRoot(root) })
    .resolveAnchor({ pir: 'https://pir.example', light: lightOn('11'.repeat(32)), network: 'regtest' });
  assert.equal(anchor.snapshotHeight, root.height);
});
