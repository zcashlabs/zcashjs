// The live voting flow (live-flow.mjs) on Node: the wallet and voting on the WASI voting
// engine @zcashlabs/zcash.js-voting-engine ships, with Node's fetch serving the engine's network.
import { liveInputs, runLiveFlow } from './live-flow.mjs';

const [stateDir, accountIndex] = process.argv.slice(2);
const sdk = await import('../../dist/src/index.js');
const { createVoting } = await import('../../packages/voting/index.js');
const { createEngine } = await import('../../packages/voting/engine/node.js');
const { wasm } = await import('../../packages/voting-engine/index.js');
const inputs = liveInputs();
const engine = await createEngine({ wasm, root: stateDir });
try {
  const results = await runLiveFlow({
    sdk, createVoting, inputs, platform: 'node', accountIndex: Number(accountIndex), stateDir, fetchImpl: globalThis.fetch,
    votingOptions: { engine },
    open: name => sdk.createWalletClient(inputs.endpoint, {
      network: inputs.network, runtime: { engine }, storage: { kind: 'native-filesystem', path: `/${name}` },
    }),
  });
  console.log(JSON.stringify(results));
} finally { await engine.close(); }
