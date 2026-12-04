// A synthetic empty regtest chain served in-process through a custom light transport.
import assert from 'node:assert/strict';
import { createLightClient, defineNetwork, encodeNetworkParameters } from '@zcashlabs/zcash.js';
import { blockBytes, tipBytes, bytesField, scalar, concat, revision } from '../clients/light-chain-reads-fixtures.js';
import { networkBinding } from '../../dist/src/network.js';

export const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
export const network = await defineNetwork({ identity: 'scan-durability', genesisHash: '03'.repeat(32),
  ...encodeNetworkParameters({ encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1,
    Heartwood: 1, Canopy: 1, Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1 }) });
const { definition, codec } = networkBinding(network);
export const tip = 40;
const hashAt = height => new Uint8Array(32).fill(height === 0 ? 3 : 0x40 + height);
const text = (field, value) => bytesField(field, new TextEncoder().encode(value));
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
// BlockRange { start: BlockID { height }, end: BlockID { height } } with single-byte heights.
const range = request => { assert.equal(request[0], 0x0a); const end = 2 + request[1]; return [request[3], request[end + 3]]; };

export function chain(control = { ranges: [] }) {
  return createLightClient({ network, transport: {
    kind: 'custom-lightwallet', sourceId: 'scan-durability', protocolRevision: revision,
    async unary({ method, request }) {
      if (method === 'GetLightdInfo') return concat(text(1, 'fixture'), text(2, 'synthetic'), text(4, 'regtest'), scalar(5, 1),
        text(6, codec.consensusContext(definition.parametersFormat, definition.parameters.bytes, 1).branchId.toString(16).padStart(8, '0')),
        scalar(7, tip), text(18, 'v0.5.0'));
      if (method === 'GetLatestBlock') return tipBytes(tip, hashAt(tip));
      if (method === 'GetTreeState') {
        const height = request[0] === 8 ? request[1] : 0;
        return concat(text(1, 'regtest'), ...(height ? [scalar(2, height)] : []), text(3, hex(hashAt(height))), scalar(4, height + 1),
          text(5, '000000'), text(6, '000000'), text(7, '000000'));
      }
      if (method === 'GetAddressUtxos') return new Uint8Array();
      throw Error(`Unexpected fixture method: ${method}`);
    },
    async *stream({ method, request }) {
      if (method !== 'GetBlockRange') { assert.ok(['GetTaddressTransactions', 'GetSubtreeRoots'].includes(method), method); return; }
      const [start, end] = range(request);
      control.ranges.push([start, end]);
      for (let h = start; h <= end; h++) yield blockBytes(h, hashAt(h), hashAt(h - 1), concat(scalar(5, 2), bytesField(8, new Uint8Array())));
      control.onRange?.();
    },
  } });
}
