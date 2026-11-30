// Encrypted browser-opfs wallets in headless Firefox (#33): the WASM wallet encrypts OPFS
// storage with its own primitives, in the same format as Node and native storage.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { firefoxOptions } from '../support/firefox-options.js';

const root = resolve(import.meta.dirname, '../..');
const SERVED = ['/dist/', '/tests/wallet/'];
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
const pause = ms => new Promise(done => setTimeout(done, ms));

test('browser-opfs wallets are encrypted at rest with encryptionKey (#33)', { timeout: 900000 }, async () => {
  assert.ok(existsSync(join(root, 'dist/src/index.js')), 'run npm run build first');
  const page = '<!doctype html><meta charset="utf-8"><title>opfs encryption</title><script type="module">'
    + "import { run } from '/tests/wallet/opfs-encryption-browser.js';"
    + 'run().then(value => { window.opfsResult = { value }; }, error => { window.opfsResult = { error: String(error), stack: error.stack }; });'
    + '</script>';
  const server = createServer((req, res) => {
    // Cross-origin isolation, which shared WebAssembly memory needs.
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    const path = new URL(req.url, 'http://local').pathname;
    let body;
    if (path === '/') body = page;
    else if (SERVED.some(prefix => path.startsWith(prefix)) && !path.includes('..')) {
      try { body = readFileSync(join(root, path)); } catch { /* 404 */ }
    }
    if (body === undefined) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': path === '/' ? 'text/html' : TYPES[extname(path)] ?? 'application/octet-stream' });
    res.end(body);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const driver = spawn(process.env.GECKODRIVER ?? 'geckodriver', ['--host', '127.0.0.1', '--port', '0', '--websocket-port', '0'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [driver.stdout, driver.stderr]) stream.on('data', chunk => { log += chunk; });
  let session, endpoint;
  try {
    for (const until = Date.now() + 30000; !endpoint; await pause(50)) {
      endpoint = log.match(/Listening on (127\.0\.0\.1:\d+)/)?.[1];
      assert.ok(Date.now() < until, `geckodriver did not start: ${log}`);
    }
    const request = async (path, method = 'GET', body) => {
      const response = await fetch(`http://${endpoint}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      const { value } = await response.json();
      if (!response.ok) throw Error(`${path}: ${JSON.stringify(value)}`);
      return value;
    };
    const created = await request('/session', 'POST', { capabilities: { alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': firefoxOptions(process.env.FIREFOX) } } });
    session = created.sessionId;
    await request(`/session/${session}/url`, 'POST', { url: origin });
    let answer;
    for (const until = Date.now() + 600000; !answer; await pause(200)) {
      assert.ok(Date.now() < until, 'page result deadline');
      answer = await request(`/session/${session}/execute/sync`, 'POST', { script: 'return window.opfsResult || null;', args: [] });
    }
    assert.equal(answer.error, undefined, `${answer.error}\n${answer.stack}`);
    const results = answer.value;
    assert.deepEqual(results, {
      first: 'opened', header: 'ZJSWENC1', wrongKey: 'STORAGE_KEY_MISMATCH', noKey: 'STORAGE_KEY_MISMATCH',
      again: 'opened', plainFirst: 'opened', plainWithKey: 'STORAGE_KEY_MISMATCH',
    });
  } finally {
    if (session) await fetch(`http://${endpoint}/session/${session}`, { method: 'DELETE' }).catch(() => {});
    driver.kill();
    server.close();
  }
});
