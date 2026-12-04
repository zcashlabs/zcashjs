// Every ErrorCode the SDK declares has a row in the errors table of
// docs/api/errors-lifecycle.md (#332).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

// Rows another change adds; drop each from this list once its row is in the table.
const PENDING = new Set(['ASSET_UNAVAILABLE', 'ASSET_INTEGRITY']);

test('the errors table lists every ErrorCode (#332)', () => {
  const union = /export type ErrorCode =([^;]+);/.exec(read('src/types.ts'))?.[1];
  assert.ok(union, 'ErrorCode not found in src/types.ts');
  const codes = [...union.matchAll(/'([A-Z_]+)'/g)].map(match => match[1]);
  assert.ok(codes.length > 50, `only ${codes.length} codes parsed`);
  // The first cell of each table row: one or more `CODE`s.
  const documented = new Set([...read('docs/api/errors-lifecycle.md').matchAll(/^\| ([^|]+) \|/gm)]
    .flatMap(([, cell]) => [...cell.matchAll(/`([A-Z_]+)`/g)].map(match => match[1])));
  const missing = codes.filter(code => !documented.has(code) && !PENDING.has(code));
  assert.deepEqual(missing, [], `add rows to the errors table in docs/api/errors-lifecycle.md for: ${missing.join(', ')}`);
  const unknown = [...documented].filter(code => !codes.includes(code));
  assert.deepEqual(unknown, [], `the errors table lists codes that are not ErrorCodes: ${unknown.join(', ')}`);
});
