// `@zcashlabs/zcash.js-voting/engine` types the same, Node and browser options alike, under
// moduleResolution bundler and node16, and createEngine is async on both hosts (#146).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { engineConsumer } from './bundle-engine.js';

const repository = resolve(import.meta.dirname, '../..');
const CONSUMER = `
import { createEngine, type BrowserVotingEngine, type NodeVotingEngine } from '@zcashlabs/zcash.js-voting/engine';
const node: NodeVotingEngine = await createEngine({ wasm: 'engine.wasm', root: '/srv/voting' });
const browser: BrowserVotingEngine = await createEngine({ wasm: new URL('https://app.test/engine.wasm'), directory: 'voting' });
const bundled: NodeVotingEngine = await createEngine({ root: '/srv/voting' });
const defaults: BrowserVotingEngine = await createEngine();
node.call(0, 'version', new Uint8Array());
browser.connect(new MessageChannel().port1);
await node.close();
await browser.close();
await bundled.close();
await defaults.close();
// @ts-expect-error createEngine resolves with the engine on every host
createEngine({ wasm: 'engine.wasm', root: '/srv/voting' }).call(0, 'version', new Uint8Array());
// @ts-expect-error an unknown option
await createEngine({ wasm: 'engine.wasm', rooot: '/srv/voting' });
`;

for (const resolution of ['bundler', 'node16']) {
  test(`engine types resolve under moduleResolution ${resolution} (#146)`, t => {
    assert.ok(existsSync(join(repository, 'dist/src/index.d.ts')), 'run npm run build first');
    const consumer = engineConsumer();
    t.after(() => rmSync(consumer, { recursive: true, force: true }));
    writeFileSync(join(consumer, 'consumer.ts'), CONSUMER);
    writeFileSync(join(consumer, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', module: resolution === 'bundler' ? 'ESNext' : 'Node16', moduleResolution: resolution,
        lib: ['ES2022', 'DOM'], types: [], strict: true, noEmit: true },
      files: ['consumer.ts'],
    }));
    try {
      execFileSync(process.execPath, [join(repository, 'node_modules/typescript/bin/tsc'), '-p', consumer], { encoding: 'utf8' });
    } catch (error) { assert.fail(error.stdout || error.message); }
  });
}
