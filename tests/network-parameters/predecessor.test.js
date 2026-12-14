// #482: the only schedule a retained proposal may be validated under, other than the current
// one, is the current document's exact predecessor (NU8 unscheduled, every other height equal).
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseNetworkParameters, predecessorParameters } from '../../dist/src/network-parameters.js';

const v2 = '{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,'
  + '"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405}';
const v3 = Nu8 => v2.replace('}', `,"Nu8":${Nu8}}`);
const current = { parametersFormat: 'zcash-js-network/3',
  parameters: parseNetworkParameters(new TextEncoder().encode(v3(3685000)), 'zcash-js-network/3') };
const decode = bytes => bytes === null ? null : new TextDecoder().decode(bytes);

test('accepts exactly the /2 and unscheduled /3 predecessors', () => {
  assert.equal(decode(predecessorParameters(current, { parametersFormat: 'zcash-js-network/2', parameters: v2 })), v2);
  assert.equal(decode(predecessorParameters(current,
    { parametersFormat: 'zcash-js-network/3', parameters: v3(null) })), v3(null));
});

test('rejects anything else', () => {
  for (const reviewed of [
    undefined, null, 'x', {},
    { parametersFormat: 'zcash-js-network/3', parameters: v3(3685000) }, // the current document itself
    { parametersFormat: 'zcash-js-network/3', parameters: v3(3685001) }, // a different NU8 height
    { parametersFormat: 'zcash-js-network/2', parameters: v2.replace('3543405', '3543406') }, // NU7 moved
    { parametersFormat: 'zcash-js-network/2', parameters: v2.replace('"main"', '"test"') }, // other encoding
    { parametersFormat: 'zcash-js-network/3', parameters: v2 }, // format mismatch
    { parametersFormat: 'zcash-js-network/1', parameters: v2 },
    { parametersFormat: 'zcash-js-network/2', parameters: ` ${v2}` }, // non-canonical
    { parametersFormat: 'zcash-js-network/2', parameters: v2 + ' '.repeat(4096) },
  ]) assert.equal(predecessorParameters(current, reviewed), null, JSON.stringify(reviewed));
  // A current document that does not schedule NU8 has no predecessor.
  const unscheduled = { parametersFormat: 'zcash-js-network/3',
    parameters: parseNetworkParameters(new TextEncoder().encode(v3(null)), 'zcash-js-network/3') };
  assert.equal(predecessorParameters(unscheduled, { parametersFormat: 'zcash-js-network/2', parameters: v2 }), null);
  const legacy = { parametersFormat: 'zcash-js-network/2',
    parameters: parseNetworkParameters(new TextEncoder().encode(v2), 'zcash-js-network/2') };
  assert.equal(predecessorParameters(legacy, { parametersFormat: 'zcash-js-network/2', parameters: v2 }), null);
});
