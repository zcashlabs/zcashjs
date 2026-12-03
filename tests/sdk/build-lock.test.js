import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock } from '../../scripts/build-lock.js';

const lockModule = new URL('../../scripts/build-lock.js', import.meta.url).href;
const temporary = t => {
  const directory = mkdtempSync(join(tmpdir(), 'build-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

// Another process that takes `lock`; resolves once it reports waiting for it.
async function waiter(lock) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireLock } from ${JSON.stringify(lockModule)};
    const release = acquireLock(${JSON.stringify(lock)}, 'rev', { poll: 20 });
    console.log('acquired'); release();`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '', exit: new Promise(resolve => child.on('exit', resolve)), child };
  child.stdout.on('data', data => { output.stdout += data; });
  child.stderr.on('data', data => { output.stderr += data; });
  while (!output.stderr.includes('Waiting')) {
    assert.equal(child.exitCode, null, output.stderr);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return output;
}

test('a second build waits for the first, then proceeds', async t => {
  const lock = join(temporary(t), 'rev/build.lock');
  const release = acquireLock(lock, 'rev');
  assert.throws(() => acquireLock(lock, 'rev'), /already held by this process/);
  const second = await waiter(lock);
  assert.match(second.stderr, new RegExp(`Waiting for another build of rev \\(pid ${process.pid} `));
  assert.equal(second.stdout, '');
  release();
  assert.equal(await second.exit, 0);
  assert.equal(second.stdout, 'acquired\n');
  assert.equal(existsSync(lock), false);
});

test('a lock left by a process that died is taken over; a live or foreign one is not', async t => {
  const directory = temporary(t);
  const lock = join(directory, 'build.lock');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(lock, JSON.stringify({ pid: dead, host: hostname() }));
  const release = acquireLock(lock, 'rev', { log: () => assert.fail('a stale lock must not wait') });
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, process.pid);
  release();
  assert.deepEqual(readdirSync(directory), []);

  const killed = new Set();
  for (const owner of [{ pid: process.ppid, host: hostname() }, { pid: dead, host: `${hostname()}-elsewhere` }]) {
    writeFileSync(lock, JSON.stringify(owner));
    const waiting = await waiter(lock);
    await new Promise(resolve => setTimeout(resolve, 100));
    waiting.child.kill();
    killed.add(`build.lock.${waiting.child.pid}.draft`);
    await waiting.exit;
    assert.equal(waiting.stdout, '', 'never acquired');
    assert.deepEqual(JSON.parse(readFileSync(lock, 'utf8')), owner);
    // Killed at an arbitrary moment, a waiter may leave its own draft (never read as a
    // lock); nothing else is left behind.
    assert.deepEqual(readdirSync(directory).filter(name => !killed.has(name)), ['build.lock']);
  }
});
