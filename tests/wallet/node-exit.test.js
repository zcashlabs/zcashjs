// A closed wallet leaves nothing that keeps Node alive, even with its signer still undisposed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const child = fileURLToPath(new URL('./node-exit-child.mjs', import.meta.url));

function run(mode) {
  return new Promise((resolve, reject) => {
    const started = Date.now(), out = [];
    const proc = spawn(process.execPath, ['--no-warnings', child, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    proc.stdout.on('data', chunk => out.push(chunk));
    proc.stderr.on('data', chunk => out.push(chunk));
    // Generous for a loaded machine; a leaked handle never exits at all.
    const timer = setTimeout(() => proc.kill('SIGKILL'), 60000);
    proc.on('error', reject);
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, ms: Date.now() - started, output: Buffer.concat(out).toString() });
    });
  });
}

for (const mode of ['open-close', 'sync-close', 'dispose-after-close']) {
  test(`Node exits by itself after ${mode}`, async t => {
    const result = await run(mode);
    t.diagnostic(`${result.ms} ms: ${result.output.trim()}`);
    assert.equal(result.signal, null, `the process had to be killed:\n${result.output}`);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /^closed \[\]$/m);
  });
}
