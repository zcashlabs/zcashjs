// Bundles the browser voting engine (`@zcashlabs/zcash.js-voting/engine`) as an app would:
// from a consumer with both packages installed, through the package exports.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repository = resolve(import.meta.dirname, '../..');

// Rolldown copies `new URL('./x.js', import.meta.url)` as-is; Vite's worker plugin bundles
// each `new Worker(new URL(...))` as its own chunk. This is that plugin's core.
const moduleWorkers = {
  name: 'module-workers',
  async transform(code, id) {
    let out = code;
    for (const [match, , spec] of code.matchAll(/new Worker\(new URL\((['"])(\.{1,2}\/[^'"]+)\1, import\.meta\.url\)/g)) {
      const ref = this.emitFile({ type: 'chunk', id: (await this.resolve(spec, id)).id });
      out = out.replace(match, `new Worker(new URL(import.meta.ROLLUP_FILE_URL_${ref}, import.meta.url)`);
    }
    return out === code ? null : out;
  },
};

const bundlers = {
  async rolldown(consumer, out) {
    const { rolldown } = await import('rolldown');
    const bundle = await rolldown({ input: join(consumer, 'entry.mjs'), cwd: consumer, platform: 'browser', plugins: [moduleWorkers] });
    try { await bundle.write({ dir: out, format: 'es', entryFileNames: 'entry.js' }); } finally { await bundle.close(); }
  },
  async webpack(consumer, out) {
    const { default: webpack } = await import('webpack');
    const compiler = webpack({ mode: 'production', context: consumer, target: ['web', 'es2022'], entry: './entry.mjs', devtool: false,
      optimization: { minimize: false }, performance: { hints: false }, experiments: { outputModule: true },
      output: { path: out, filename: 'entry.js', module: true, library: { type: 'module' } } });
    let stats;
    try { stats = await new Promise((done, fail) => compiler.run((error, result) => (error ? fail(error) : done(result)))); }
    finally { await new Promise(done => compiler.close(done)); }
    const { errors, warnings } = stats.toJson({ all: false, errors: true, warnings: true });
    if (errors.length || warnings.length) throw new Error([...errors, ...warnings].map(w => w.message).join('\n'));
  },
};

/** A temporary app with the voting package, its engine package and the SDK installed. Remove it when done. */
export function engineConsumer() {
  const consumer = mkdtempSync(join(tmpdir(), 'voting-engine-consumer-'));
  const scope = join(consumer, 'node_modules/@zcashlabs');
  mkdirSync(scope, { recursive: true });
  const voting = join(scope, 'zcash.js-voting');
  cpSync(join(repository, 'packages/voting'), voting, { recursive: true });
  const engine = join(scope, 'zcash.js-voting-engine');
  cpSync(join(repository, 'packages/voting-engine'), engine, { recursive: true });
  // A packed engine package always has its engine; a checkout gets it from
  // scripts/build-voting-package.js. A stand-in module will do.
  if (!existsSync(join(engine, 'engine.wasm'))) writeFileSync(join(engine, 'engine.wasm'), Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
  symlinkSync(repository, join(scope, 'zcash.js'), 'dir');
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  return consumer;
}

/**
 * Bundles the engine with `bundler` ('rolldown' or 'webpack') into `out` (a new temporary
 * directory by default). Returns `{ out, files }`, `files` mapping each emitted .js file to its code.
 */
export async function bundleEngine(bundler, out = mkdtempSync(join(tmpdir(), `voting-engine-${bundler}-`))) {
  const consumer = engineConsumer();
  try {
    writeFileSync(join(consumer, 'entry.mjs'), "export { createEngine } from '@zcashlabs/zcash.js-voting/engine';\n");
    await bundlers[bundler](consumer, out);
  } finally { rmSync(consumer, { recursive: true, force: true }); }
  const files = new Map();
  for (const name of readdirSync(out, { recursive: true })) {
    if (/\.m?js$/.test(name)) files.set(name, readFileSync(join(out, name), 'utf8'));
  }
  return { out, files };
}
