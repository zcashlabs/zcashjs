// The dependency-graph digest a mobile build's receipt records is the same from any
// checkout of one bindings/ source, so a build made in one checkout (or restored from a
// cache, or built on another machine) verifies in another (#363).
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkMobileNotices, dependencyGraph, dependencyGraphLines } from '../../scripts/build-native-wallet.js';

const root = resolve(import.meta.dirname, '../..');
const sha = data => createHash('sha256').update(data).digest('hex');

// The fixture and digest of `graph_digest_ignores_the_checkout_path` in
// bindings/xtask/src/mobile.rs: both sides of the check compute the same digest.
const tree = dir => [
  `zcashjs-bindings-native v0.1.0 (${dir}/crates/native)`,
  `zcashjs-bindings-core v0.1.0 (${dir}/crates/core)`,
  'serde v1.0.0',
  `zakura-lightwire v0.1.0 (${dir}/lightwire)`,
  'serde_derive v1.0.0 (proc-macro)',
  `zcashjs-bindings-core v0.1.0 (${dir}/crates/core) (*)`,
  'serde_derive v1.0.0 (proc-macro) (*)',
  'zcash_voting v5.4.0 (https://github.com/example/zcash_voting?branch=main#5ef7bf5e)',
  '',
].join('\n');

test('the dependency graph names path crates relative to bindings/ (#363)', () => {
  const one = dependencyGraphLines(tree('/home/a/zcash.js/bindings'), '/home/a/zcash.js/bindings');
  const two = dependencyGraphLines(tree('/srv/ci/work/zcash.js-wt-2/bindings'), '/srv/ci/work/zcash.js-wt-2/bindings');
  assert.deepEqual(one, two);
  assert.deepEqual(one, ['serde v1.0.0', 'serde_derive v1.0.0 (proc-macro)', 'zakura-lightwire v0.1.0 (lightwire)',
    'zcash_voting v5.4.0 (https://github.com/example/zcash_voting?branch=main#5ef7bf5e)',
    'zcashjs-bindings-core v0.1.0 (crates/core)', 'zcashjs-bindings-native v0.1.0 (crates/native)']);
  assert.equal(sha(one.join('\n')), 'a39b5f86336aa51d6844934bbfed92ffdc62a0f75a4582eb3bcda9fc58350adf');
  // A crate outside the checkout keeps its path, and so changes the digest.
  assert.notDeepEqual(dependencyGraphLines(tree('/home/a/zcash.js/bindings'), '/home/b/zcash.js/bindings'), one);
});

const cargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

test('cargo tree from two checkouts gives one graph, and a receipt from one passes the notices check in the other (#363)',
  { skip: !cargo && 'cargo is not installed' }, () => {
    const source = join(root, 'bindings');
    const copy = join(mkdtempSync(join(tmpdir(), 'zcash-graph-')), 'elsewhere', 'bindings');
    try {
      cpSync(source, copy, { recursive: true,
        filter: path => !/^\/(target|\.cache|node_modules|build)$/.test(path.slice(source.length)) });
      for (const voting of [false, true]) {
        const here = dependencyGraph(source, { voting }), there = dependencyGraph(copy, { voting });
        assert.ok(here.some(line => line.startsWith('zcashjs-bindings-native v') && line.endsWith(' (crates/native)')), 'a workspace crate, by its relative path');
        assert.ok(!here.some(line => line.includes(source)), 'no checkout path in the graph');
        assert.deepEqual(there, here, `${voting ? 'voting' : 'wallet'} graph`);
        checkMobileNotices({ source: copy }, { dependencyGraphSha256: sha(here.join('\n')) }, { voting });
      }
    } finally { rmSync(resolve(copy, '../..'), { recursive: true, force: true }); }
  });

test('a supplied voting build is refused when either shipped native notice differs from HEAD (#454)',
  { skip: !cargo && 'cargo is not installed' }, () => {
    const source = join(root, 'bindings');
    const receipt = { dependencyGraphSha256: sha(dependencyGraph(source, { voting: true }).join('\n')) };
    const base = mkdtempSync(join(tmpdir(), 'zcash-notices-'));
    const git = (...args) => { const r = spawnSync('git', ['-C', base, ...args], { stdio: 'ignore' }); assert.equal(r.status, 0, args.join(' ')); };
    try {
      mkdirSync(join(base, 'licenses'));
      const names = ['NATIVE.txt', 'native-sources.json'];
      for (const name of names) cpSync(join(root, 'licenses', name), join(base, 'licenses', name));
      git('init', '-q'); git('add', 'licenses');
      git('-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '-q', '-m', 'notices');
      // The committed copy is admitted, so each refusal below is the altered file alone.
      checkMobileNotices({ source }, receipt, { voting: true, base });
      for (const name of names) {
        const path = join(base, 'licenses', name), committed = readFileSync(path);
        const altered = Buffer.from(committed); altered[altered.length - 2] ^= 1;
        assert.ok(altered.length > 0 && !altered.equals(committed));
        writeFileSync(path, altered);
        assert.throws(() => checkMobileNotices({ source }, receipt, { voting: true, base }),
          new RegExp(`licenses/${name.replace('.', '\\.')} differs from HEAD`));
        writeFileSync(path, committed);
      }
      checkMobileNotices({ source }, receipt, { voting: true, base });
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
