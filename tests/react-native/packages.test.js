import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const manifest = path => JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));

test('the companion packages carry the SDK license', () => {
  const license = readFileSync(join(root, 'LICENSE'), 'utf8');
  for (const path of ['packages/react-native', 'packages/voting']) {
    assert.equal(readFileSync(join(root, path, 'LICENSE'), 'utf8'), license, path);
    assert.equal(manifest(path).license, 'MIT', path);
  }
});
