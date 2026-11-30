import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeSource } from '../../scripts/build-native-wallet.js';

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'native-source-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.email', 'native-source@example.invalid');
  git('config', 'user.name', 'native-source');
  mkdirSync(join(root, 'bindings'));
  writeFileSync(join(root, 'bindings/Cargo.toml'), '[workspace]\n');
  writeFileSync(join(root, 'README.md'), 'a\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'init');
  return { root, git };
}

test('the native identity is the git tree of bindings/, not the commit', () => {
  const { root, git } = repository();
  try {
    const first = nativeSource({ root });
    assert.equal(first.revision, git('rev-parse', 'HEAD:bindings'));
    assert.equal(first.source, join(root, 'bindings'));
    assert.equal(first.sdk, join(root, '.cache/native', first.revision, 'sdk'));
    // A JavaScript-only commit keeps the identity, so the native build is reused.
    writeFileSync(join(root, 'README.md'), 'b\n');
    git('commit', '--quiet', '-am', 'docs');
    assert.equal(nativeSource({ root }).revision, first.revision);
    // A Rust change produces a new identity.
    writeFileSync(join(root, 'bindings/Cargo.toml'), '[workspace]\nmembers = []\n');
    git('commit', '--quiet', '-am', 'rust');
    assert.notEqual(nativeSource({ root }).revision, first.revision);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('uncommitted bindings/ changes are refused unless explicitly tolerated', () => {
  const { root } = repository();
  try {
    writeFileSync(join(root, 'README.md'), 'dirty outside\n');
    assert.doesNotThrow(() => nativeSource({ root }));
    writeFileSync(join(root, 'bindings/Cargo.toml'), '[workspace]\n# edit\n');
    assert.throws(() => nativeSource({ root }), /uncommitted changes/);
    assert.doesNotThrow(() => nativeSource({ root, requireClean: false }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
