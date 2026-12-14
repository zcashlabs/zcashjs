import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('runtime ships the shared notices and its own distribution README (#454)', async t => {
  const root = resolve(import.meta.dirname, '../..');
  const bindings = join(root, 'bindings');
  const notices = ['CODECS.txt', 'NATIVE.txt', 'PLATFORM.txt', 'RUST-NIGHTLY.html', 'RUST-STABLE.html', 'native-sources.json'];
  for (const name of notices) {
    assert.ok(lstatSync(join(root, 'licenses', name)).isFile(), name);
    assert.equal(lstatSync(join(bindings, 'licenses', name), { throwIfNoEntry: false }), undefined, name);
  }
  const { copyRuntimeNotices } = await import('../../bindings/runtime/notices.mjs');
  const output = mkdtempSync(join(tmpdir(), 'runtime-notices-'));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  copyRuntimeNotices(bindings, output);
  const dir = join(output, 'licenses');
  assert.deepEqual(readdirSync(dir).sort(), [...notices, 'README.md'].sort());
  for (const name of readdirSync(dir)) {
    const source = name === 'README.md' ? bindings : root;
    assert.ok(readFileSync(join(dir, name)).equals(readFileSync(join(source, 'licenses', name))), name);
  }
});
