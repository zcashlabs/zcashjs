import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const { nodeHasSecurityFloor } = await import('../../dist/src/runtime/node-version.js');

test('the Node security floor is the first fixed release on each line', () => {
  for (const version of ['22.23.4', '22.24.0', '24.22.1', '24.23.0', '26.12.1', '26.13.0', '27.0.0', '30.1.2']) {
    assert.ok(nodeHasSecurityFloor(version), version);
  }
  for (const version of ['22.3.0', '22.23.3', '23.11.0', '24.22.0', '25.9.0', '26.8.1', '26.12.0']) {
    assert.ok(!nodeHasSecurityFloor(version), version);
  }
});

test('the SDK warns once when imported on Node without the fix', () => {
  // A stand-in Node version: the SDK reads process.versions.node when it is imported.
  const run = version => spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} });
    await import(${JSON.stringify(resolve(root, 'dist/src/index.js'))});
    (await import(${JSON.stringify(resolve(root, 'dist/src/runtime/node-version.js'))})).checkNodeSecurityFloor();`],
  { encoding: 'utf8' });
  const old = run('26.8.1');
  assert.equal(old.status, 0, old.stderr);
  assert.equal(old.stderr.match(/\[ZCASHJS_NODE_SECURITY\]/g)?.length, 1, old.stderr);
  assert.match(old.stderr, /needs Node 22\.23\.4\+, 24\.22\.1\+ or 26\.12\.1\+.*this is Node 26\.8\.1/);
  const fixed = run('26.12.1');
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.doesNotMatch(fixed.stderr, /ZCASHJS_NODE_SECURITY/);
});

test('a React Native `process` shim with versions.node gets no Node warning (#342)', () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(globalThis, 'navigator', { value: { product: 'ReactNative' }, configurable: true });
    Object.defineProperty(process.versions, 'node', { value: '18.0.0' });
    (await import(${JSON.stringify(resolve(root, 'dist/src/runtime/node-version.js'))})).checkNodeSecurityFloor();`],
  { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /ZCASHJS_NODE_SECURITY/);
});
