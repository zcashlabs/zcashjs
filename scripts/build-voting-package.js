// Bundle the voting engine (wasm32-wasip1-threads) into packages/voting, so Node and
// browser apps get it from npm instead of building bindings/. Runs as the voting
// package's prepack. The engine is built from the committed bindings/, the same
// revision the SDK pins, and recorded with its hash in engine/build.json.
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildVotingEngine, nativeSource } from './build-native-wallet.js';

const root = resolve(import.meta.dirname, '..');
const engineDir = join(root, 'packages/voting/engine');
const { revision } = nativeSource();
const wasm = buildVotingEngine();
const bytes = readFileSync(wasm);
copyFileSync(wasm, join(engineDir, 'engine.wasm'));
writeFileSync(join(engineDir, 'build.json'), `${JSON.stringify({
  nativeRevision: revision,
  engine: { file: 'engine.wasm', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
}, null, 2)}\n`);
console.error(`voting engine ${revision.slice(0, 12)}: ${bytes.length} bytes`);
