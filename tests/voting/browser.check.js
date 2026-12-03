// @zcashlabs/zcash.js-voting in a browser (headless Firefox): the wallet and voting on
// the voting engine (wasm32-wasip1-threads) in workers, with files in OPFS.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { buildVotingEngine } from '../../scripts/build-native-wallet.js';
import { firefoxOptions } from '../support/firefox-options.js';
import { bundleEngine } from './bundle-engine.js';

const root = resolve(import.meta.dirname, '../..');
const SERVED = ['/dist/', '/packages/voting/', '/bindings/crates/voting/tests/fixtures/', '/tests/voting/'];
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
const pause = ms => new Promise(done => setTimeout(done, ms));

test('voting runs in a browser in the voting engine with JavaScript serving its network', { timeout: 3600000 }, async () => {
  assert.ok(existsSync(join(root, 'dist/src/index.js')), 'run npm run build first');
  const wasm = buildVotingEngine();
  // The engine as an app ships it: bundled, its workers emitted as chunks (#145).
  const { out: engine } = await bundleEngine('rolldown');
  const page = '<!doctype html><meta charset="utf-8"><title>voting</title><script type="module">'
    + "import { run } from '/tests/voting/browser-scenario.js';"
    + 'run().then(value => { window.votingResult = { value }; }, error => { window.votingResult = { error: String(error), stack: error.stack }; });'
    + '</script>';
  const server = createServer((req, res) => {
    // Cross-origin isolation, which shared WebAssembly memory needs.
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    const path = new URL(req.url, 'http://local').pathname;
    let body;
    if (path === '/') body = page;
    else if (path === '/engine.wasm') body = readFileSync(wasm);
    else if (path.includes('..')) body = undefined;
    else if (path.startsWith('/engine/')) {
      try { body = readFileSync(join(engine, path.slice('/engine/'.length))); } catch { /* 404 */ }
    } else if (SERVED.some(prefix => path.startsWith(prefix))) {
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
      answer = await request(`/session/${session}/execute/sync`, 'POST', { script: 'return window.votingResult || null;', args: [] });
    }
    assert.equal(answer.error, undefined, `${answer.error}\n${answer.stack}`);
    const results = answer.value;
    assert.equal(results.crossOriginIsolated, true);
    assert.equal(results.quiescence, 'needs_bundle_setup');
    assert.equal(results.driverRequests, 0);
    assert.ok(results.proposals > 0);
    assert.equal(results.secondOwner, 'STORAGE_BUSY');
    assert.deepEqual(results.files, ['wallet']);
    assert.ok(results.walletFiles.includes('voting.db') && !results.walletFiles.some(name => /-(wal|shm)$/.test(name)), results.walletFiles.join());
    assert.equal(results.votingHeader, 'ZJSWENC1\x03', 'voting.db encrypted with the wallet key');
  } finally {
    if (session) await fetch(`http://${endpoint}/session/${session}`, { method: 'DELETE' }).catch(() => {});
    driver.kill();
    server.close();
    rmSync(engine, { recursive: true, force: true });
  }
});
