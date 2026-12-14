// The local NU8 regtest stack the PQ integration harnesses share (#459): zakurad, ztreamerd
// in Docker (through the ssh-to-localhost Docker route), and the upstream PQ signer's `fund`
// tool, which pays a mature legacy coinbase to a Bonsai receiver.
import { execFile, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
export const NU8 = 120;
export const MINER = 'tmLPctKo9j49rtCSKpwEBpLBeykiTGomGQs'; // P2PKH of secret key 1
export const IMAGE = process.env.ZTREAMER_IMAGE
  ?? 'ghcr.io/zcashlabs/ztreamer@sha256:8dcd7d4517e664bc3333a3fa05a88bede06682987f2e39c65bf13f120e322711';
const DOCKER = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o',
  `UserKnownHostsFile=${process.env.SSH_KNOWN_HOSTS ?? '/home/jack/nu8-ssh-known'}`, 'localhost', 'docker'];
export const J = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x);
/** The regtest parameters, for `encodeNetworkParameters`. */
export const PARAMETERS = { encoding: 'regtest', Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1,
  Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 1, Nu8: NU8 };
const port = () => new Promise(r => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

/**
 * Starts zakurad and ztreamerd in `dir`. `ready(height)` is called with the light server's
 * tip; `light` supplies a client to wait on (the caller creates it once the network is known).
 */
export async function startStack({ dir, label, zakurad, signer, initialBlocks = NU8 + 8 }) {
  mkdirSync(dir, { recursive: true });
  const [rpcPort, p2pPort, gPort, mPort] = [await port(), await port(), await port(), await port()];
  writeFileSync(`${dir}/zakurad.toml`, `[network]
p2p_stack = "legacy"
network = "Regtest"
listen_addr = "127.0.0.1:${p2pPort}"
[network.testnet_parameters]
lockbox_disbursements = [{ address = "t26YoyZ1iPgiMEWL4zGUm74eVWfhyDMXzY2", amount = 0 }]
[network.testnet_parameters.activation_heights]
"NU5" = 1
"NU6" = 1
"NU6.1" = 1
"NU6.2" = 1
"NU6.3" = 1
"NU7" = 1
"NU8" = ${NU8}
[rpc]
listen_addr = "127.0.0.1:${rpcPort}"
enable_cookie_auth = true
cookie_dir = "${dir}/cookie"
[state]
cache_dir = "${dir}/chain"
[mining]
miner_address = "${MINER}"
`);
  const nodeLog = openSync(`${dir}/zakurad.log`, 'w');
  const node = spawn(zakurad, ['--config', `${dir}/zakurad.toml`, 'start'], { stdio: ['ignore', nodeLog, nodeLog] });
  const container = `${label}-${Date.now().toString(36)}`;
  let cookie, light, started = false, coin = 0;
  const rpc = async (method, params = []) => {
    const r = await fetch(`http://127.0.0.1:${rpcPort}`, {
      method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(cookie).toString('base64')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const d = await r.json();
    if (d.error) throw new Error(`${method}: ${J(d.error)}`);
    return d.result;
  };
  const stack = {
    dir, rpc, grpc: `127.0.0.1:${gPort}`, genesisHash: null,
    /** Waits until the light client reports the node's tip. */
    async tipSync() {
      const t = (await rpc('getblockchaininfo')).blocks;
      for (let i = 0; i < 120; i++) { if (light && (await light.getTip()).height >= t) return; await delay(500); }
      if (light) throw new Error('indexer did not reach tip');
    },
    async mine(n) { await rpc('generate', [n]); await stack.tipSync(); },
    useLight(client) { light = client; },
    async mempool() { return rpc('getrawmempool', []); },
    /** Pays a mature legacy coinbase to a Bonsai receiver (upstream's fund tool); returns the txid. */
    async fund(address, zat, name) {
      const tip = (await rpc('getblockchaininfo')).blocks;
      const fee = (await rpc('getstandardfee', []))?.standard_fee ?? 5000;
      const u = (await rpc('getaddressutxos', [{ addresses: [MINER] }]))
        .filter(x => x.height > 0 && x.height + 100 <= tip).sort((x, y) => x.height - y.height)[coin++];
      writeFileSync(`${dir}/coinbase-${name}.hex`, await rpc('getrawtransaction', [u.txid, 0]));
      await exec(signer, ['fund', '1', String(NU8), String(tip + 1), String(fee), `${dir}/coinbase-${name}.hex`,
        String(u.outputIndex), String(u.height), address, String(zat), `${dir}/fund-${name}.hex`]);
      return rpc('sendrawtransaction', [readFileSync(`${dir}/fund-${name}.hex`, 'utf8').trim()]);
    },
    async stop() {
      if (started) {
        await exec(DOCKER[0], [...DOCKER.slice(1), 'logs', container])
          .then(r => writeFileSync(`${dir}/ztreamerd.log`, r.stdout + r.stderr)).catch(() => {});
        await exec(DOCKER[0], [...DOCKER.slice(1), 'rm', '-f', container]).catch(e => console.log('container rm failed', e.message));
      }
      node.kill('SIGINT');
      await Promise.race([new Promise(r => node.once('exit', r)), delay(15_000)]);
      if (node.exitCode === null) node.kill('SIGKILL');
      closeSync(nodeLog);
      if (!process.env.KEEP_CHAIN) rmSync(`${dir}/chain`, { recursive: true, force: true });
    },
  };
  try {
    for (let i = 0; ; i++) {
      try { cookie = readFileSync(`${dir}/cookie/.cookie`, 'utf8').trim(); await rpc('getblockhash', [0]); break; }
      catch (e) { if (i > 240) throw e; await delay(500); }
    }
    await rpc('generate', [initialBlocks]);
    started = true;
    await exec(DOCKER[0], [...DOCKER.slice(1), 'run', '-d', '--name', container, '--label', `zcashjs=${label}`,
      '--network', 'host', '--read-only', '--user', '1000:1000', '--tmpfs', '/var/lib/ztreamer:rw,size=2g,uid=1000',
      '--tmpfs', '/tmp', '-v', `${dir}/cookie/.cookie:/run/zakura/cookie:ro`, IMAGE,
      '--remote-rpc', `http://127.0.0.1:${rpcPort}`, '--remote-rpc-cookie', '/run/zakura/cookie',
      '--grpc-listen', `127.0.0.1:${gPort}`, '--metrics-listen', `127.0.0.1:${mPort}`,
      '--index-dir', '/var/lib/ztreamer/index', '--index-map-size', '1073741824']);
    stack.genesisHash = await rpc('getblockhash', [0]);
    return stack;
  } catch (e) {
    await stack.stop();
    throw e;
  }
}
