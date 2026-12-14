// #125: distinct native failures keep a distinct, actionable public shape.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { errorInfo } from '../../dist/src/wallet/worker.js';

test('a busy store is retryable with nothing to reopen (#125)', () => {
  const { error, invalid } = errorInfo('STORAGE_BUSY', 'payment_get');
  assert.equal(invalid, false);
  assert.deepEqual([error.code, error.retryable, error.recovery], ['STORAGE_BUSY', true, 'none']);
  const damaged = errorInfo('STORAGE_ERROR', 'payment_get').error;
  assert.deepEqual([damaged.retryable, damaged.recovery], [false, 'reopen']);
});

test('every STORAGE_BUSY the SDK raises is retryable with nothing to reopen (#431)', () => {
  const sites = [];
  for (const file of ['src/wallet/accounts.ts', 'src/wallet/sync.ts', 'src/wallet/host.ts']) {
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    for (const [, args] of source.matchAll(/failure\(\s*'STORAGE_BUSY',([\s\S]*?)\)\s*;/g)) {
      const [, recovery, , retryable] = args.split(',').map(arg => arg.trim());
      sites.push(file);
      assert.deepEqual([recovery, retryable], ["'none'", 'true'], `${file}: failure('STORAGE_BUSY',${args})`);
    }
  }
  assert.ok(sites.length >= 6, `found ${sites.length} sites`);
});

test('grouped codes keep the runtime tag as a sanitized detail (#125)', () => {
  const scan = errorInfo('SCAN_FAILED', 'scan_ingest_batch').error;
  const chain = errorInfo('CHAIN_MISMATCH', 'scan_ingest_batch').error;
  assert.equal(scan.code, 'PROTOCOL_MISMATCH');
  assert.equal(chain.code, 'PROTOCOL_MISMATCH');
  assert.deepEqual([scan.detail, chain.detail], ['SCAN_FAILED', 'CHAIN_MISMATCH']);
  const budget = errorInfo('SCAN_BATCH_LIMIT', 'scan_ingest_batch');
  assert.deepEqual([budget.error.code, budget.error.detail, budget.invalid], ['RESOURCE_LIMIT', 'SCAN_BATCH_LIMIT', false]);
  assert.equal(errorInfo('INSUFFICIENT_FUNDS', 'fused_send').error.detail, undefined, 'no detail when the code is the tag');
  const unmapped = errorInfo('BACKEND_ERROR', 'payment_get');
  // An unmapped tag is not part of the vocabulary, so it is not exposed as detail.
  assert.deepEqual([unmapped.error.code, unmapped.error.detail, unmapped.invalid], ['RUNTIME_UNAVAILABLE', undefined, true]);
  const outage = errorInfo('TRANSPORT_ERROR', 'pir_task_step').error;
  assert.deepEqual([outage.retryable, outage.recovery], [true, 'none']);
  assert.equal(errorInfo('PIR_UNAVAILABLE', 'pir_enhance_mode').invalid, false, 'a browser Enhance call never closes the wallet');
  assert.equal(errorInfo('scan failed: /home/x', 'payment_get').error.detail, undefined, 'only the fixed vocabulary');
});

test('a partial unified address request names its cause (#356)', () => {
  const { error, invalid } = errorInfo('ADDRESS_REQUEST_INCOMPLETE', 'address_next');
  assert.equal(invalid, false);
  assert.deepEqual([error.code, error.detail, error.stage, error.recovery],
    ['INVALID_ARGUMENT', 'ADDRESS_REQUEST_INCOMPLETE', 'validation', 'correct-input']);
});

test('every PQ operation failure has a public code and keeps its tag (#459)', () => {
  const expected = {
    RECIPIENT_CONSENT_REQUIRED: ['INVALID_ARGUMENT', 'correct-input'],
    CONFIRMATION_REQUIRED: ['INVALID_ARGUMENT', 'correct-input'],
    UNSUPPORTED_ROUTE: ['UNSUPPORTED_POOL', 'correct-input'],
    EXTERNAL_SIGNING_UNSUPPORTED: ['METHOD_NOT_SUPPORTED', 'correct-input'],
    FUNDING_EVIDENCE_REQUIRED: ['SYNC_REQUIRED', 'sync'],
  };
  for (const [tag, [code, recovery]] of Object.entries(expected)) {
    const { error, invalid } = errorInfo(tag, 'payment_get');
    assert.equal(invalid, false, `${tag} never invalidates the wallet`);
    assert.deepEqual([error.code, error.recovery, error.detail], [code, recovery, tag]);
  }
});
