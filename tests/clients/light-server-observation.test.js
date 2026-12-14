import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { acceptedArtifacts, fixtureFetch, serveObservationFixtures } from './light-server-observation-fixtures.js';
import { observationChecks } from './light-server-observation-checks.js';
import { buildRoot as build } from '../support/paths.js';
const { readLightdInfo, requirePqTransparentSupport, pqTransparentUnsupportedMessage } = await import(pathToFileURL(build + '/src/clients/light-server-observation.js'));
const { createGrpcWebByteTransport } = await import(pathToFileURL(build + '/src/clients/grpc-web.js'));
const packet = await acceptedArtifacts();
const { createLightwire } = await import(pathToFileURL(packet.directory + '/codec.mjs'));
const codec = createLightwire(packet.assets.get('wasm/zakura_lightwire_bg.wasm'));
test('actual accepted Rust codec + byte transport + observation assertions', async () => {
  const original = globalThis.fetch;
  const requests = [];
  let fixture;
  try {
    if (process.env.LIGHT_OBSERVATION_HTTP === '1') fixture = await serveObservationFixtures(new Map(), { onCreate: value => { fixture = value; } });
    else globalThis.fetch = fixtureFetch(requests);
    const result = await observationChecks({ readLightdInfo, createGrpcWebByteTransport, codec, origin: fixture?.origin ?? 'http://fixture.invalid' });
    const received = fixture?.requests ?? requests;
    assert.equal(received.length, 39);
    assert.ok(received.every(r => r.path === '/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLightdInfo' && r.method === 'POST' && r.body === 'AAAAAAA='));
    console.log(JSON.stringify({ ...result, node: process.version, requests: received.length, sockets: !!fixture, codec: packet.provenance }));
  } finally { globalThis.fetch = original; await fixture?.close(); }
});

test('the shipped codec reads pqTransparentSupport from a v0.7.0-pq.1 server (#453)', async () => {
  // The accepted fixture codec above predates field 19; the SDK's own codec decodes it.
  const { initialize } = await import(pathToFileURL(build + '/src/runtime/lightwire-capsule.mjs'));
  const original = globalThis.fetch;
  try {
    globalThis.fetch = fixtureFetch([]);
    const observation = await readLightdInfo({ codec: initialize(),
      transport: createGrpcWebByteTransport('http://fixture.invalid?case=protocol-v070-pq1-pq', { timeoutMs: 2000 }), sourceId: 'local label' });
    assert.equal(observation.protocolRevision, 'v0.7.0-pq.1');
    assert.equal(observation.pqTransparentSupport, true);
    requirePqTransparentSupport(observation);
  } finally { globalThis.fetch = original; }
});

test('PQ transparent discovery refuses servers without pqTransparentSupport (#453)', () => {
  for (const observation of [{ pqTransparentSupport: false }, {}]) {
    assert.throws(() => requirePqTransparentSupport(observation),
      error => error.code === 'METHOD_NOT_SUPPORTED' && error.message === pqTransparentUnsupportedMessage);
  }
  assert.equal(requirePqTransparentSupport({ pqTransparentSupport: true }), undefined);
});
