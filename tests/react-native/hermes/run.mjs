// Run dist/react-native on the Hermes engine React Native pins, through the real JSI
// module over the native library. Inputs (built separately, see README):
//   HERMES_SRC, HERMES_BUILD   Hermes source and CMake build (targets hermes, libhermes)
//   HERMES_LIB                 optional: the engine library, default HERMES_BUILD's
//                              API/hermes/libhermes.so (Hermes V1: lib/libhermesvm.so)
//   RN_ROOT                    the react-native package (CallInvoker headers)
//   POLYFILLS                  node_modules with abort-controller and react-native-url-polyfill
//   NATIVE                     a `cargo xtask build-mobile --targets host` output
//   BABEL                      node_modules with @babel/core and @react-native/babel-preset
//   RN_ABORT_API               optional: React Native 0.87+'s abort-api (rn-abort-api.mjs) to
//                              install instead of the abort-controller polyfill
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { rolldown } from 'rolldown';
import { expectedStalledNative } from '../stalled-native-checks.mjs';

const here = import.meta.dirname, root = resolve(here, '../../..');
const env = name => { const value = process.env[name]; assert.ok(value, `${name} is required`); return resolve(value); };
const [hermesSrc, hermesBuild, rnRoot, polyfills, native, babelModules] =
  ['HERMES_SRC', 'HERMES_BUILD', 'RN_ROOT', 'POLYFILLS', 'NATIVE', 'BABEL'].map(env);
const hermesLib = process.env.HERMES_LIB ? resolve(process.env.HERMES_LIB) : join(hermesBuild, 'API/hermes/libhermes.so');
const rnAbortApi = process.env.RN_ABORT_API ? resolve(process.env.RN_ABORT_API) : undefined;
const out = join(root, 'build/hermes-run', process.env.RN_VERSION ?? 'default');
mkdirSync(out, { recursive: true });

// React Native's own URL and URLSearchParams (Libraries/Blob), which it installs as globals
// (Libraries/Core/setUpXHR.js) and the companion package's url.js replaces: Flow types
// stripped by this version's Babel preset, imports kept, the native blob module absent.
const { createRequire } = await import('node:module');
const babelRequire = createRequire(join(babelModules, 'noop.js'));
const babel = babelRequire('@babel/core');
const rnUrl = join(out, 'rn-url');
mkdirSync(rnUrl, { recursive: true });
for (const name of ['URL.js', 'URLSearchParams.js']) {
  const { code } = babel.transformFileSync(join(rnRoot, 'Libraries/Blob', name), {
    babelrc: false, configFile: false, sourceType: 'module', compact: false,
    presets: [[babelRequire.resolve('@react-native/babel-preset'),
      { unstable_transformProfile: 'hermes-stable', enableBabelRuntime: false, dev: false, disableImportExportTransform: true }]],
  });
  writeFileSync(join(rnUrl, name), code);
}
writeFileSync(join(rnUrl, 'NativeBlobModule.js'), 'export default null;\n');

// 1. The bundle Hermes evaluates (one script, as Metro produces).
let bigintLiterals = 0;
const bundle = await rolldown({
  input: join(here, 'entry.mjs'),
  // Resolve the polyfills' CommonJS dependencies as Metro does.
  platform: 'browser',
  // Metro evaluates every imported module; package.json sideEffects:false must not
  // drop the environment setup (Metro does not tree-shake).
  treeshake: { moduleSideEffects: true },
  transform: { target: 'es2017' },
  // Metro's resolution: react-native, browser, then main (never `module`).
  resolve: { modules: [polyfills, join(root, 'node_modules')], mainFields: ['react-native', 'browser', 'main'] },
  plugins: [{
    // package.json sideEffects:false would otherwise drop the import-only setup modules.
    name: 'keep-side-effects',
    async resolveId(id, importer, options) {
      if (id.startsWith('\0') || options?.custom?.keep) return undefined;
      const resolved = await this.resolve(id, importer, { ...options, skipSelf: true, custom: { keep: true } });
      return resolved && !resolved.external ? { ...resolved, moduleSideEffects: true } : resolved;
    },
  }, {
    name: 'companion',
    // The host installs the JSI transport exactly as the TurboModule's install() does.
    resolveId: id => /^@zcashlabs\/zcash\.js-native(-voting)?(-android|-ios)?$/.test(id) ? '\0companion'
      : id === 'react-native' ? '\0react-native' : id === 'zakura-test:abort-api' ? '\0abort-api'
        : id === 'zakura-test:rn-url' ? join(rnUrl, 'URL.js') : undefined,
    load: id => id === '\0companion' ? 'export {};'
      : id === '\0abort-api' ? (rnAbortApi
        ? `export { AbortController } from ${JSON.stringify(join(rnAbortApi, 'webapis/dom/abort-api/AbortController.js'))};
export { AbortSignal_public as AbortSignal } from ${JSON.stringify(join(rnAbortApi, 'webapis/dom/abort-api/AbortSignal.js'))};
export { default as Event } from ${JSON.stringify(join(rnAbortApi, 'webapis/dom/events/Event.js'))};
export const processShim = true;`
        : "export { AbortController, AbortSignal } from 'abort-controller/dist/abort-controller.mjs'; export const Event = undefined; export const processShim = false;")
      // What react-native-url-polyfill reads from React Native (Android values).
      : id === '\0react-native' ? "export const Platform = { OS: 'android', Version: 34 }; export const NativeModules = {};"
        : undefined,
  }],
  onLog(level, log) {
    if (log.code === 'CIRCULAR_DEPENDENCY' || log.code === 'EVAL') return;
    // es2017 has no BigInt literal syntax; rolldown leaves them in (Hermes supports them)
    // and warns once per literal, with a code frame each.
    if (log.code === 'TOLERATED_TRANSFORM' && log.message.includes('Big integer literals')) bigintLiterals++;
    else console.error(`${level}: ${log.message}`);
  },
});
if (bigintLiterals) console.error(`rolldown: ${bigintLiterals} BigInt literals kept as-is for target es2017 (TOLERATED_TRANSFORM)`);
await bundle.write({ file: join(out, 'bundle.raw.js'), format: 'iife', inlineDynamicImports: true });
await bundle.close();
// Metro runs every module, node_modules included, through React Native's Babel preset
// with the Hermes profile before Hermes compiles it.
const transformed = babel.transformFileSync(join(out, 'bundle.raw.js'), {
  babelrc: false, configFile: false, sourceType: 'script', compact: false,
  presets: [[babelRequire.resolve('@react-native/babel-preset'),
    { unstable_transformProfile: 'hermes-stable', enableBabelRuntime: false, dev: false }]],
});
writeFileSync(join(out, 'bundle.js'), transformed.code);

// 2. The host: Hermes + JSI module + native library.
const host = join(out, 'zakura-hermes-host');
execFileSync('g++', ['-std=c++20', '-O1', join(here, 'host.cpp'), join(root, 'packages/react-native/cpp/ZakuraJsi.cpp'),
  '-I', join(hermesSrc, 'API'), '-I', join(hermesSrc, 'API/jsi'), '-I', join(hermesSrc, 'public'),
  '-I', join(rnRoot, 'ReactCommon/callinvoker'), '-I', join(rnRoot, 'ReactCommon'), '-I', join(root, 'packages/react-native/cpp'),
  '-I', join(root, 'packages/react-native/include'),
  hermesLib, '-L', join(hermesBuild, 'jsi'), '-ljsi',
  '-L', join(native, 'host'), '-lzcashjs_bindings_native',
  `-Wl,-rpath,${dirname(hermesLib)}:${join(hermesBuild, 'jsi')}:${join(native, 'host')}`, '-pthread', '-o', host], { stdio: 'inherit' });

// 3. Run.
const scratch = mkdtempSync(join(tmpdir(), 'zcash-hermes-'));
try {
  const output = execFileSync(host, [join(out, 'bundle.js'), scratch], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000 });
  const results = JSON.parse(output.trim().split('\n').at(-1));
  assert.equal(results.engine, 'hermes');
  assert.equal(results.wasm, 'undefined');
  assert.deepEqual(results.viewing, { operations: 7, independentAuthorities: 3, cancelled: 2, unknownReceivers: true });
  assert.ok(results.birthday && results.pczt && results.signer);
  // Every example check ran and passed on Hermes, with the host's timers measuring the JS thread (#453).
  assert.deepEqual(results.example.map(line => line.replace(/ \(.*\)$/, '')), [
    'Viewing keys and addresses: ok', 'Proving parameter options: ok', 'Memory wallet: ok',
    'Encrypted durable wallet and reopen: ok', 'NU8 network document (version 3): ok',
    'Testnet preset NU8 at 4726000: ok', 'NU8 wallet create/open and network binding: ok',
    'Bonsai without a server: ok', 'Proving files verified off the JS thread: ok']);
  assert.deepEqual(results.missingNative, Array(6).fill('RUNTIME_UNAVAILABLE'));
  assert.deepEqual(results.leaked, [], 'the SDK installs no globals beyond TextDecoder/TextEncoder (#343)');
  assert.equal(results.abortApi, rnAbortApi ? 'react-native' : 'abort-controller');
  assert.equal(results.abortAnyCalls, 0);
  assert.equal(results.processShim, rnAbortApi ? '18.0.0' : null);
  for (const [label, latency] of Object.entries(results.latency)) {
    assert.equal(latency.flat, true, `${label}: ms per call as calls accumulate (#341): ${JSON.stringify(latency)}`);
  }
  {
    const { abortMs, closeMs, ...stalled } = results.stalledNative;
    console.error(`stalled native: abort settled in ${abortMs} ms, close in ${closeMs} ms`);
    assert.deepEqual(stalled, expectedStalledNative, '#381');
  }
  assert.deepEqual(results.lateAbortController, ['hash', 'hash', 'hash'], '#434');
  // Only the last fake view (6 bytes at offset 2 of 8) is whole and in bounds.
  assert.deepEqual(results.fakeViews, [...Array(8).fill('INVALID_ARGUMENT'), 'called']);
  writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
  // 4. A JS reload with a wallet open and calls in flight (#279, #280): the old JS
  // runtime is destroyed, and the new one reopens the wallet.
  const reload = execFileSync(host, ['--reload', join(here, 'reload.js'), scratch],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000 });
  const reloaded = JSON.parse(reload.trim().split('\n').at(-1));
  assert.equal(reloaded.reload, true);
  console.log(JSON.stringify(reloaded));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
