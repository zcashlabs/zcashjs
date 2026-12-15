// #482: submission consent recorded before a built-in preset rebind bound its route to the
// network definition the operation was reviewed under: the same identity and genesis with the
// earlier document. The native payment state names that document (`reviewedUnder`), and the
// SDK derives the route under it, so the recorded consent still matches; every other
// operation keeps the current definition's route. No network access: the clients are only
// constructed against a loopback URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLightClient } from '../../dist/src/light.js';
import { defineNetwork } from '../../dist/src/network.js';
import { PaymentSource } from '../../dist/src/wallet/payment-source.js';

const endpoint = 'http://127.0.0.1:9/';
const schedule = '"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405';
// Both mainnet predecessors, exactly as stored: zcash-js-network/2 and the 2.0.0 /3 preset.
const PREDECESSORS = [
  ['zcash-js-network/2', `{${schedule}}`],
  ['zcash-js-network/3', `{${schedule},"Nu8":null}`],
];

const source = async network => new PaymentSource(await createLightClient(endpoint, { network }), network);

test('a pre-rebind operation keeps the route its consent recorded; others use the current one', async () => {
  const current = await defineNetwork('mainnet');
  const now = await source(current);
  const route = await now.route();
  assert.match(route, /^[0-9a-f]{64}$/);
  assert.equal(await now.route(null), route);
  assert.equal(await now.route(undefined), route);
  for (const [parametersFormat, parameters] of PREDECESSORS) {
    // What the SDK that reviewed the operation derived: the preset identity and genesis, with
    // that exact earlier document.
    const before = await defineNetwork({
      identity: current.identity, genesisHash: current.genesisHash, parametersFormat,
      parameters: new TextEncoder().encode(parameters),
    });
    const recorded = await (await source(before)).route();
    assert.notEqual(recorded, route, parametersFormat);
    assert.equal(await now.route({ parametersFormat, parameters }), recorded, parametersFormat);
  }
});

test('a malformed reviewed document is a protocol failure, not a route', async () => {
  const now = await source(await defineNetwork('mainnet'));
  for (const reviewed of [
    { parametersFormat: 'zcash-js-network/4', parameters: '{}' },
    { parametersFormat: 'zcash-js-network/3' },
    { parametersFormat: 'zcash-js-network/3', parameters: 'x'.repeat(4097) },
    'zcash-js-network/3',
  ]) {
    await assert.rejects(now.route(reviewed), { code: 'PROTOCOL_MISMATCH' }, JSON.stringify(reviewed));
  }
});
