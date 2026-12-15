import assert from 'node:assert/strict';
import test from 'node:test';
import { Server, ServerCredentials } from '@grpc/grpc-js';
import { createLightClient, defineNetwork, getConsensusContext, grpc } from '../../dist/src/index.js';
import { networkBinding } from '../../dist/src/network.js';
import { networkDefinition } from './light-client-fixture.js';
import { readFileSync } from 'node:fs';
import { scalar, bytesField, concat, blockBytes, tipBytes } from '../clients/light-chain-reads-fixtures.js';

const text = (field, value) => bytesField(field, new TextEncoder().encode(value));
const endpoint = 'http://127.0.0.1:1';

test('built-in schedules match the pinned protocol plus deployed NU7 and scheduled NU8 at every upgrade boundary', async () => {
  const schedules = {
    // Mainnet NU8: Zakura v1.10.0 (Common 7.0.0-rc.1) schedules it at 3,685,000 (#482).
    mainnet: [347500,419200,653600,903000,1046400,1687104,2726400,3146400,3364600,3428143,3543405,3685000],
    testnet: [207500,280000,584000,903800,1028500,1842420,2976000,3536500,4052000,4134000,4465026,4726000],
  };
  for (const [name, heights] of Object.entries(schedules)) {
    const network = await defineNetwork(name);
    const { definition, codec } = networkBinding(network);
    assert.equal(network.identity, `zcash-${name}`);
    assert.equal(definition.parametersFormat, 'zcash-js-network/3');
    assert.deepEqual(definition.parameters.heights, heights);
    const context = at => codec.consensusContext(definition.parametersFormat, definition.parameters.bytes, at);
    for (const height of heights.filter(h => h !== null)) {
      assert.notEqual(context(height - 1).branchId, context(height).branchId);
    }
    assert.equal(context(heights[10] - 1).branchId, 0x37a5165b);
    assert.equal(context(heights[10]).branchId, 0x77190ad9);
    assert.equal(context(heights[11] - 1).branchId, 0x77190ad9);
    assert.equal(context(heights[11]).branchId, 0x42e13092);
    assert.equal(context(heights[11] + 1).branchId, 0x42e13092);
    assert.equal(context(0xffff_ffff).branchId, 0x42e13092);
  }
  // The public API agrees with the codec across mainnet NU8 (#482).
  const mainnet = await defineNetwork('mainnet');
  for (const [targetHeight, branchId] of [[3684999, 0x77190ad9], [3685000, 0x42e13092], [3685001, 0x42e13092]]) {
    assert.equal(getConsensusContext({ network: mainnet, targetHeight }).branchId, branchId, `mainnet ${targetHeight}`);
  }
  assert.equal((await defineNetwork()).genesisHash, '00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08');
  assert.equal((await defineNetwork('testnet')).genesisHash, '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38');
  await assert.rejects(defineNetwork('regtest'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(defineNetwork('https://example.com'), { code: 'INVALID_ARGUMENT' });
});

// The Rust wallet rebinds stored older presets only to these exact bytes (#482).
test('the wallet rebind successors are the exact built-in preset bytes', async () => {
  const schema = readFileSync(new URL('../../bindings/crates/core/src/wallet/schema.rs', import.meta.url), 'utf8');
  for (const [name, constant] of [['mainnet', 'MAIN_V3'], ['testnet', 'TEST_V3']]) {
    const { definition } = networkBinding(await defineNetwork(name));
    const text = new TextDecoder().decode(definition.parameters.bytes);
    assert.ok(schema.includes(`const ${constant}: &str = r#"${text}"#;`), `${constant} is the ${name} preset`);
  }
});

test('endpoint shorthand defaults to mainnet and accepts full definitions or registered networks', async () => {
  assert.equal((await createLightClient(endpoint)).network.identity, 'zcash-mainnet');
  assert.equal((await createLightClient(endpoint, { network: 'testnet' })).network.identity, 'zcash-testnet');
  const definition = networkDefinition();
  const pending = createLightClient(endpoint, { network: definition });
  definition.parameters.fill(0);
  const light = await pending;
  assert.equal(light.network.identity, 'synthetic');
  assert.equal(networkBinding(light.network).definition.parameters.heights[1], 20);
  const reused = await createLightClient(endpoint, { network: light.network });
  assert.equal(reused.network, light.network);
  const explicit = createLightClient({ network: light.network, transport: grpc(endpoint, {
    sourceId: 'explicit', timeoutMs: 1000, readRetry: { attempts: 1, delayMs: 0 }, maxResponseBytes: 1024,
  }) });
  assert.equal(typeof explicit.getTip, 'function', 'old object form stays synchronous');
});

test('endpoint options reject invalid fields and accessors without evaluating them', async () => {
  for (const options of [null, { extra: true }, { network: 'typo' }, { network: null },
    { transportOptions: { timeoutMs: 0 } }, { transportOptions: { extra: 1 } },
    { transportOptions: { readRetry: { attempts: 0, delayMs: 0 } } }]) {
    await assert.rejects(createLightClient(endpoint, options), { code: 'INVALID_ARGUMENT' });
  }
  let getters = 0;
  for (const options of [
    { get network() { getters++; throw Error('secret'); } },
    { transportOptions: { get timeoutMs() { getters++; throw Error('secret'); } } },
  ]) await assert.rejects(createLightClient(endpoint, options), { code: 'INVALID_ARGUMENT' });
  assert.equal(getters, 0);
  await assert.rejects(createLightClient('https://user:secret@example.com'), { code: 'INVALID_ARGUMENT' });
});

test('endpoint defaults retain lazy handshake, transport overrides and chain mismatch checks', async t => {
  const network = await defineNetwork('testnet');
  const server = new Server();
  const service = {}, handlers = {};
  let calls = 0, mode = 'good', header;
  for (const method of ['GetLightdInfo', 'GetBlockRange', 'GetLatestBlock']) {
    service[method] = {
      path: '/cash.z.wallet.sdk.rpc.CompactTxStreamer/' + method,
      requestStream: false, responseStream: method === 'GetBlockRange',
      requestSerialize: Buffer.from, requestDeserialize: Buffer.from,
      responseSerialize: Buffer.from, responseDeserialize: Buffer.from,
    };
    handlers[method] = (call, callback) => {
      calls++;
      header = call.metadata.get('x-test')[0];
      if (method === 'GetLightdInfo') callback(null, concat(
        text(4, 'test'), scalar(5, 280000), text(6, mode === 'branch' ? '00000000' : '37a5165b'),
        scalar(7, 4134000), text(18, 'v0.5.0'),
      ));
      else if (method === 'GetLatestBlock') callback(null, tipBytes(4134000));
      else {
        call.write(blockBytes(1, undefined, mode === 'genesis' ? new Uint8Array(32) : Buffer.from(network.genesisHash, 'hex').reverse()));
        call.end();
      }
    };
  }
  server.addService(service, handlers);
  t.after(() => server.forceShutdown());
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)));
  const url = `http://127.0.0.1:${port}`;
  const options = { network: 'testnet', transportOptions: { sourceId: 'override', headers: async () => ({ 'x-test': 'yes' }) } };
  const pending = createLightClient(url, options);
  options.transportOptions.sourceId = 'mutated';
  const light = await pending;
  assert.equal(calls, 0, 'construction does not contact server');
  assert.equal((await light.getTip()).sourceId, 'override');
  assert.equal(header, 'yes');
  const mainnet = await createLightClient(url);
  await assert.rejects(mainnet.getTip(), { code: 'NETWORK_MISMATCH' });
  for (mode of ['branch', 'genesis']) {
    const bad = await createLightClient(url, { network: 'testnet' });
    await assert.rejects(bad.getTip(), { code: 'NETWORK_MISMATCH' });
  }
});

// Mainnet NU8 at 3,685,000 (#482): a fresh handshake checks the branch the server reports for
// its own tip, so a correct NU8 server is admitted from H and an NU7 one is refused there.
test('fresh mainnet handshakes across NU8 check branch, chain, Sapling height and genesis', async t => {
  const H = 3685000, NU7 = '77190ad9', NU8 = '42e13092';
  const network = await defineNetwork('mainnet');
  const server = new Server();
  const service = {}, handlers = {};
  let info = {}, genesis = Buffer.from(network.genesisHash, 'hex').reverse(), blockReads = 0;
  for (const method of ['GetLightdInfo', 'GetBlockRange', 'GetLatestBlock']) {
    service[method] = {
      path: '/cash.z.wallet.sdk.rpc.CompactTxStreamer/' + method,
      requestStream: false, responseStream: method === 'GetBlockRange',
      requestSerialize: Buffer.from, requestDeserialize: Buffer.from,
      responseSerialize: Buffer.from, responseDeserialize: Buffer.from,
    };
    handlers[method] = (call, callback) => {
      if (method === 'GetLightdInfo') callback(null, concat(
        text(4, info.chain), scalar(5, info.sapling), text(6, info.branch), scalar(7, info.height), text(18, 'v0.5.0'),
      ));
      else if (method === 'GetLatestBlock') callback(null, tipBytes(info.height));
      else { blockReads++; call.write(blockBytes(1, undefined, genesis)); call.end(); }
    };
  }
  server.addService(service, handlers);
  t.after(() => server.forceShutdown());
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)));
  const url = `http://127.0.0.1:${port}`;
  const handshake = async (fields, good = Buffer.from(network.genesisHash, 'hex').reverse()) => {
    info = { chain: 'main', sapling: 419200, ...fields };
    genesis = good;
    return (await createLightClient(url)).getTip();
  };
  for (const [height, branch] of [[H - 1, NU7], [H, NU8], [H + 1, NU8]]) {
    assert.equal((await handshake({ height, branch })).height, height, `tip ${height} ${branch}`);
  }
  for (const [height, branch] of [[H - 1, NU8], [H, NU7], [H + 1, NU7], [H, '00000000']]) {
    await assert.rejects(handshake({ height, branch }), { code: 'NETWORK_MISMATCH', message: /branch ID/ }, `tip ${height} ${branch}`);
  }
  await assert.rejects(handshake({ height: H, branch: NU8, chain: 'test' }), { code: 'NETWORK_MISMATCH', message: /chain name/ });
  await assert.rejects(handshake({ height: H, branch: NU8, sapling: 280000 }), { code: 'NETWORK_MISMATCH', message: /Sapling/ });
  const reads = blockReads;
  await assert.rejects(handshake({ height: H, branch: NU8 }, new Uint8Array(32)), { code: 'NETWORK_MISMATCH', message: /genesis/ });
  assert.equal(blockReads, reads + 1, 'genesis is verified separately, through block 1');
  // At tip H-1 the server reports NU7 for its tip, and the next transaction targets NU8.
  assert.equal(getConsensusContext({ network, targetHeight: H - 1 }).branchId, 0x77190ad9);
  assert.equal(getConsensusContext({ network, targetHeight: H - 1 + 1 }).branchId, 0x42e13092);
});
