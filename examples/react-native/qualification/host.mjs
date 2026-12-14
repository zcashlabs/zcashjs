#!/usr/bin/env node
// Host runner for the #455 P4 physical Android qualification (./README.md). Without --run it
// only checks what it can without touching the device (read-only `adb devices`) and prints
// the exact commands a run would issue. With --run it starts the disposable loopback regtest
// stack (tests/integration/pq-stack.mjs), forwards its ports to the device with `adb reverse`,
// installs the APK, drives each phase of qualification/journey.js by launching (and killing)
// the app, collects the JSON results, and removes everything it added.
//
//   node examples/react-native/qualification/host.mjs --device <serial> --apk <path> [--run]
//     [--control-port 8790] [--keep-app] [--out <dir>]
//   env (for --run): ZAKURAD, PQ_SIGNER, optional ZTREAMER_IMAGE, SSH_KNOWN_HOSTS
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, accessSync, constants } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const PACKAGE = 'com.zcashlabs.zcashjs.example';
const ACTIVITY = `${PACKAGE}/.MainActivity`;
const PHASE_TIMEOUT_MS = 15 * 60_000;

const args = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const run = flag('run');
const device = option('device');
const apk = option('apk') && resolve(option('apk'));
const controlPort = Number(option('control-port', '8790'));
const runId = `qual-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const out = resolve(option('out', `/home/jack/nu8-tmp/455-mob-${runId}`));
const J = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x, 2);

// The phases, in order; `host` runs after the phase's result arrives, `kill` phases are
// force-stopped when they announce their kill point. Every phase is a fresh app launch.
const PHASES = [
  { phase: 'setup' },
  { phase: 'fund', needs: r => ({ bIronwood: r.setup.b.ironwood }) },
  { phase: 'pay', needs: r => ({ cBonsai: r.setup.c.bonsai }) },
  { phase: 'discover' },
  { phase: 'spend-sign', kill: true, needs: r => ({ bIronwood: r.setup.b.ironwood }) },
  { phase: 'spend-recover' },
  { phase: 'handoff-export', kill: true, needs: r => ({ aIronwood: r.setup.a.ironwood }) },
  { phase: 'handoff-resume' },
  { phase: 'reopen' },
];

const adb = (...rest) => ['adb', '-s', device ?? '<serial>', ...rest];
/** @returns {[string, string[]][]} */
const commands = ({ grpcPort = '<grpc-port>' } = {}) => [
  ['# before', adb('reverse', `tcp:${controlPort}`, `tcp:${controlPort}`)],
  ['# before', adb('reverse', `tcp:${grpcPort}`, `tcp:${grpcPort}`)],
  ['# before', adb('install', apk ?? '<apk>')],
  ['# each phase', adb('shell', 'am', 'force-stop', PACKAGE)],
  ['# each phase', adb('shell', 'am', 'start', '-W', '-n', ACTIVITY)],
  ['# after', adb('reverse', '--remove', `tcp:${controlPort}`)],
  ['# after', adb('reverse', '--remove', `tcp:${grpcPort}`)],
  ...(flag('keep-app') ? [] : /** @type {[string, string[]][]} */ ([['# after', adb('uninstall', PACKAGE)]])),
];

async function preflight() {
  const problems = [];
  const facts = { runId, out, device, apk, controlPort, package: PACKAGE };
  if (!device) problems.push('--device <serial> is required (the Pixel approved for this run)');
  if (!apk) problems.push('--apk <path> is required (an APK built with ZCASH_QUALIFICATION_CONTROL, see README)');
  else if (!existsSync(apk)) problems.push(`APK not found: ${apk}`);
  else facts.apkSha256 = createHash('sha256').update(readFileSync(apk)).digest('hex');
  if (!(controlPort > 1024 && controlPort < 65536)) problems.push(`bad --control-port ${controlPort}`);
  for (const name of ['ZAKURAD', 'PQ_SIGNER']) {
    const value = process.env[name];
    if (!value) problems.push(`${name} is not set`);
    else try { accessSync(value, constants.X_OK); } catch { problems.push(`${name} is not executable: ${value}`); }
  }
  if (!existsSync(`${root}/dist/src/index.js`)) problems.push(`SDK not built: ${root}/dist/src/index.js (npm run build)`);
  // Read-only: lists attached devices; changes nothing on them.
  try {
    const { stdout } = await exec('adb', ['devices']);
    const attached = stdout.split('\n').slice(1).map(line => line.trim().split(/\s+/)).filter(f => f[0]);
    facts.attached = attached.map(f => `${f[0]} ${f[1]}`);
    if (device && !attached.some(f => f[0] === device && f[1] === 'device')) problems.push(`device ${device} is not attached and authorized`);
  } catch (e) { problems.push(`adb unavailable: ${/** @type {Error} */ (e).message}`); }
  return { facts, problems };
}

function print(facts, problems) {
  console.log(J(facts));
  console.log('\nCommands a --run issues on the device (nothing else is written to it):');
  for (const [when, command] of commands()) console.log(`  ${when.padEnd(13)} ${command.join(' ')}`);
  console.log(`\nPhases: ${PHASES.map(p => p.phase + (p.kill ? ' (killed, relaunched)' : '')).join(' -> ')}`);
  console.log('Host: starts zakurad + ztreamerd (Docker over ssh localhost) on 127.0.0.1 only; funds A\'s Bonsai address with the PQ signer\'s fund tool after setup.');
  console.log(problems.length ? `\nNot ready:\n  - ${problems.join('\n  - ')}` : '\nPreflight passed.');
}

const { facts, problems } = await preflight();
print(facts, problems);
if (!run) { console.log('\nDry run: nothing was started, installed or changed. Pass --run once approved.'); process.exit(0); }
if (problems.length) { console.error('\nRefusing to run until preflight passes.'); process.exit(2); }

// ---- --run only below ----
const { startStack, PARAMETERS, NU8 } = await import(`${root}/tests/integration/pq-stack.mjs`);
const { createLightClient, defineNetwork, encodeNetworkParameters } = await import(`${root}/dist/src/index.js`);
const sh = async (...command) => { console.log(`$ ${command.join(' ')}`); return exec(command[0], command.slice(1)); };
mkdirSync(out, { recursive: true });
const installed = (await exec('adb', ['-s', device, 'shell', 'pm', 'list', 'packages', PACKAGE])).stdout.includes(`package:${PACKAGE}`);
if (installed) { console.error(`${PACKAGE} is already installed on ${device}: uninstall it first (README).`); process.exit(2); }

/** @type {Record<string, any>} */
const results = {};
/** @type {Record<string, any>} */
const record = { facts, startedAt: new Date().toISOString(), phases: [], results };
const save = () => writeFileSync(`${out}/results.json`, J(record));
/** @type {{ phase: string, config: Record<string, any> }} */ let current = { phase: 'idle', config: {} };
/** @type {any} */ let waiter = null;
/** @type {any} */ let stack;
/** @type {string[]} */ const reversed = [];
let didInstall = false;
const server = createServer(async (request, response) => {
  const body = await new Promise(r => { let s = ''; request.on('data', d => { s += d; }); request.on('end', () => r(s ? JSON.parse(s) : null)); });
  const reply = (status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(J(value)); };
  try {
    if (request.method === 'GET' && request.url === '/phase') return reply(200, current);
    if (request.method === 'POST' && request.url === '/mine') { await stack.mine(Math.min(Number(body.blocks) || 1, 10)); return reply(200, { height: (await stack.rpc('getblockchaininfo')).blocks }); }
    if (request.method === 'POST' && request.url === '/result') { waiter?.(body); return reply(200, { ok: true }); }
    reply(404, { error: 'unknown' });
  } catch (e) { reply(500, { error: String(e) }); }
});

try {
  stack = await startStack({ dir: `${out}/stack`, label: 'zcashjs-455-mob', zakurad: process.env.ZAKURAD, signer: process.env.PQ_SIGNER });
  const network = await defineNetwork({ identity: runId, genesisHash: stack.genesisHash, ...encodeNetworkParameters(PARAMETERS) });
  for (let i = 0; ; i++) {
    try { const light = await createLightClient(`http://${stack.grpc}`, { network }); await light.getTip(); stack.useLight(light); break; }
    catch (e) { if (i > 120) throw e; await new Promise(r => setTimeout(r, 500)); }
  }
  await stack.tipSync();
  await new Promise((r, j) => server.once('error', j).listen(controlPort, '127.0.0.1', () => r(undefined)));
  const grpcPort = stack.grpc.split(':')[1];
  for (const port of [String(controlPort), grpcPort]) { await sh(...adb('reverse', `tcp:${port}`, `tcp:${port}`)); reversed.push(port); }
  await sh(...adb('install', apk)); didInstall = true;
  const base = { runId, identity: runId, genesisHash: stack.genesisHash, parameters: PARAMETERS, nu8: NU8,
    endpoint: `http://${stack.grpc}`, storageKey: randomBytes(32).toString('hex') };
  for (const step of PHASES) {
    current = { phase: step.phase, config: { ...base, ...(step.needs?.(results) ?? {}) } };
    const arrived = new Promise((r, j) => { const t = setTimeout(() => j(new Error(`${step.phase} timed out`)), PHASE_TIMEOUT_MS); waiter = v => { clearTimeout(t); r(v); }; });
    await sh(...adb('shell', 'am', 'force-stop', PACKAGE));
    await sh(...adb('shell', 'am', 'start', '-W', '-n', ACTIVITY));
    const message = await arrived;
    record.phases.push({ phase: step.phase, tag: message.tag, at: new Date().toISOString() });
    results[step.phase] = message.value;
    save();
    console.log(`${step.phase}: ${message.tag}`);
    if (message.tag === 'ERROR') throw new Error(`${step.phase} failed on the device: ${J(message.value)}`);
    if (step.kill !== (message.tag === 'KILLME')) throw new Error(`${step.phase}: expected ${step.kill ? 'KILLME' : 'RESULT'}, got ${message.tag}`);
    if (step.kill) await sh(...adb('shell', 'am', 'force-stop', PACKAGE));
    if (step.phase === 'setup') { // the only funding: a mature legacy coinbase to A's Bonsai receiver
      results.funding = { txid: await stack.fund(results.setup.a.bonsai, 6_000_000, 'a') };
      await stack.mine(2);
    }
  }
  record.outcome = 'passed';
} catch (e) {
  record.outcome = 'failed'; record.error = /** @type {Error} */ (e).stack ?? String(e);
  console.error(e);
} finally {
  waiter = null;
  await exec('adb', ['-s', device, 'logcat', '-d', '-s', 'ReactNativeJS', 'AndroidRuntime']).then(r => writeFileSync(`${out}/logcat.txt`, r.stdout)).catch(() => {});
  await sh(...adb('shell', 'am', 'force-stop', PACKAGE)).catch(() => {});
  for (const port of reversed) await sh(...adb('reverse', '--remove', `tcp:${port}`)).catch(e => console.error(e.message));
  if (didInstall && !flag('keep-app')) await sh(...adb('uninstall', PACKAGE)).catch(e => console.error(e.message));
  server.close();
  await stack?.stop().catch(e => console.error(e.message));
  record.finishedAt = new Date().toISOString();
  save();
  console.log(`Results: ${out}/results.json (${record.outcome})`);
  process.exit(record.outcome === 'passed' ? 0 : 1);
}
