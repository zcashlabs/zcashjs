// #108: calls that change nothing must not advance the wallet revision, which proposals,
// scan plans and history cursors depend on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { openWalletRuntime, runtimeOptions } from '../../dist/src/runtime/wallet.js';
import { readFixture } from '../support/fixtures.js';

test('a no-op automatic retry leaves the revision unchanged (#108)', async t => {
  if (process.platform !== 'linux') return t.skip('persistent wallet storage requires Linux');
  const fixture = JSON.parse(readFixture('nu7/legacy-payment.json'));
  const path = await mkdtemp(join(tmpdir(), 'revision-noop-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, 'wallet.db'), gunzipSync(readFixture('nu7/legacy-payment.db.gz')), { mode: 0o600 });
  const network = { identity: 'revision-noop', genesisHash: fixture.genesis,
    parametersFormat: 'zcash-js-network/1', parameters: Buffer.from(fixture.parameters, 'hex') };
  const runtime = await openWalletRuntime({ network, storage: { kind: 'node-filesystem', path }, runtime: runtimeOptions() });
  try {
    const { session } = runtime, { operationId } = fixture.plan;
    const before = await session.payments.get({ operationId });
    for (let i = 0; i < 3; i++) {
      assert.equal(await session.payments.begin({ operationId, stepIndex: 0, sourceId: 'fixture',
        routeBinding: '01'.repeat(32), mode: 'automatic', wallTimeMs: 4_000_000 + i,
        monotonicElapsedMs: 4_000_000 + i, observationSequence: before.observationSequence,
        policy: { maxAttempts: 100, minIntervalMs: 100 } }), null);
    }
    const after = await session.payments.get({ operationId });
    assert.equal(after.revision, before.revision);
  } finally { await runtime.close(); }
});
