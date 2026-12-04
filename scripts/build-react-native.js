// Build dist/react-native: the SDK for React Native (Hermes), where the Zakura core is
// the native library from zcashjs-bindings-native instead of WebAssembly.
//
// One closed bundle from dist/src/react-native.js:
// - codec capsules are rebuilt from the pinned bindings JS glue, with every generated
//   wasm-bindgen import resolved to the native binding shim (crates/native/js);
// - native-glue.mjs provides the wallet glue (initializeNativeWalletRuntime, views);
// - bundled WASM/worker assets are not shipped (stub);
// - Node-only dynamic imports with computed specifiers become rejections (Metro
//   cannot bundle them, and those branches never run on React Native).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { rolldown } from 'rolldown';
import { nativeRequireBanner } from './react-native-native-require.js';

assert.equal(process.argv.length, 4, 'usage: node scripts/build-react-native.js NATIVE_SOURCE REVISION');
const root = resolve(import.meta.dirname, '..');
const source = resolve(process.argv[2]);
const revision = process.argv[3];
assert.match(revision, /^[a-f0-9]{40}$/);
const dist = join(root, 'dist/src');
const output = join(root, 'dist/react-native');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const glue = name => join(source, name);
const nativeShim = glue('crates/native/js/bindings.mjs');

// Every function the codec and wallet glue import from generated bindings.
const statelessNames = ['transaction_id', 'consensus_branch', 'viewing_open', 'viewing_decode_address',
  'viewing_select_receiver', 'validate_birthday', 'parse_standalone_pczt', 'lightwire_encode', 'lightwire_decode',
  'lightwire_encode_tree_state', 'transparent_address_decode'];
// Named imports the glue takes from generated bindings; owner-bound wallet calls reach
// native runtimes through storage.api, so those module-level names must never be used.
const imported = new Set();
for (const file of ['network.mjs', 'transaction.mjs', 'wallet.mjs', 'views.mjs', 'lightwire/codec.mjs',
  'transparent-address/codec.mjs']) {
  for (const [, names] of readFileSync(glue(file), 'utf8').matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/(?:wasm\/zakura_\w+|bindings)\.js'/g)) {
    for (const name of names.split(',').map(value => value.trim()).filter(Boolean)) imported.add(name);
  }
}
// wallet.mjs also reads members of `import * as binding from './bindings.js'`.
for (const [, name] of readFileSync(glue('wallet.mjs'), 'utf8').matchAll(/\bbinding\.(\w+)/g)) imported.add(name);
imported.delete('initSync');
const ownerBound = [...imported].filter(name => !statelessNames.includes(name)).sort();
const virtual = {
  // Without the native package the SDK's RUNTIME_UNAVAILABLE error, naming the package to add,
  // which catch-alls around native calls pass through (#302). The native side reports a
  // verdict on its input inside the result bytes; an exception from the transport itself
  // (a JSI error, a crash) never is one, so it becomes RUNTIME_UNAVAILABLE whatever its
  // type, and catch-alls do not blame the caller's input for it (#343).
  '\0native-bindings': `import { createStatelessBindings } from ${JSON.stringify(nativeShim)};
import { guardNativeTransport, nativeTransport } from ${JSON.stringify(join(dist, 'runtime/platform.js'))};
import { failure } from ${JSON.stringify(join(dist, 'errors.js'))};
let bindings, selected;
const transport = () => guardNativeTransport(selected ?? nativeTransport());
// The library must come from the bindings revision this JavaScript was built against, as a
// wallet's initialize checks: an over-the-air update that changed the SDK without a native
// rebuild fails every stateless call (defineNetwork, codecs, viewing keys, PCZT) too (#424).
const get = () => {
  if (bindings) return bindings;
  const loaded = createStatelessBindings(transport());
  if (loaded.identity().revision !== ${JSON.stringify(revision)}) {
    throw failure('PROTOCOL_MISMATCH', 'runtime', 'configure', 'The native library is from another version '
      + 'of the SDK: rebuild the app with the native package version that matches the SDK.',
      false, undefined, undefined, undefined, 'NATIVE_REVISION_MISMATCH');
  }
  return bindings = loaded;
};
/** The engine for stateless calls when it is not the JSI module (runtime.engine). */
export function useNativeTransport(native) {
  if (selected !== native) { selected = native; bindings = undefined; }
}
export function initSync() {}
${statelessNames.map(name => `export function ${name}(...args) { return get().${name}(...args); }`).join('\n')}
${ownerBound.map(name => `export function ${name}() { throw new Error('RUNTIME_UNAVAILABLE'); }`).join('\n')}
`,
  '\0primitive-capsule': `import { consensusContext, openViewingAuthority, decodeViewingAddress, selectViewingReceiver,
  validateBirthday, parseStandalonePczt } from ${JSON.stringify(glue('network.mjs'))};
import { decodeTransaction } from ${JSON.stringify(glue('transaction.mjs'))};
export function initialize() {}
export { consensusContext, decodeTransaction, openViewingAuthority, decodeViewingAddress, selectViewingReceiver,
  validateBirthday, parseStandalonePczt };
`,
  // The factories validate a byte buffer before calling initSync, which is a no-op natively.
  '\0lightwire-capsule': `import { createLightwire } from ${JSON.stringify(glue('lightwire/codec.mjs'))};
let codec;
export function initialize() { return codec ??= createLightwire(new Uint8Array(1)); }
`,
  '\0transparent-address-capsule': `import { createTransparentAddressCodec } from ${JSON.stringify(glue('transparent-address/codec.mjs'))};
let codec;
export function initialize() { return codec ??= createTransparentAddressCodec(new Uint8Array(1)); }
`,
  '\0native-glue': `export { initializeNativeWalletRuntime } from ${JSON.stringify(glue('wallet.mjs'))};
export { viewsForStorage } from ${JSON.stringify(glue('views.mjs'))};
export { consensusContext } from ${JSON.stringify(glue('network.mjs'))};
export { createRuntimeBindings, createStatelessBindings } from ${JSON.stringify(nativeShim)};
export { useNativeTransport } from '\0native-bindings';
export const expectedNativeRevision = ${JSON.stringify(revision)};
`,
  // Only Node and browsers run WebAssembly engines in workers, download artifacts or use
  // Cache Storage: the bundler drops those paths (#381).
  '\0build-flavor': 'export const webPlatforms = false;\n',
  // React Native ships no WASM/worker/proving assets inside the JS bundle.
  '\0bundled-assets': `export const bundledArtifact = Object.freeze({
  manifestUrl: 'https://react-native.invalid/zakura/manifest.json',
  manifestSha256: '${'0'.repeat(64)}',
});
export const bundledUrls = Object.freeze({});
export const bundledProving = Object.freeze({});
`,
};
const replaced = {
  'runtime/primitive-capsule.mjs': '\0primitive-capsule',
  'runtime/lightwire-capsule.mjs': '\0lightwire-capsule',
  'runtime/transparent-address-capsule.mjs': '\0transparent-address-capsule',
  'runtime/native-glue.mjs': '\0native-glue',
  'runtime/bundled-assets.mjs': '\0bundled-assets',
  'runtime/build-flavor.js': '\0build-flavor',
};

// Check the stub covers every export the real asset index provides.
const realAssets = readFileSync(join(dist, 'runtime/bundled-assets.mjs'), 'utf8');
for (const [, name] of realAssets.matchAll(/export (?:const|function|let) (\w+)/g)) {
  assert.ok(virtual['\0bundled-assets'].includes(`export const ${name} `), `react-native asset stub lacks ${name}`);
}

const { parseSync } = await import('rolldown/experimental');
// Dynamic import() expressions in `code`, found with a parser (method names such as
// `async import(args)` are not imports).
function importExpressions(id, code) {
  const found = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === 'ImportExpression') found.push(node);
    for (const key of Object.keys(node)) if (key !== 'type') walk(node[key]);
  };
  walk(parseSync(id, code, { sourceType: 'module' }).program);
  return found;
}
const inputs = {};
const intrinsics = join(dist, 'runtime/react-native-intrinsics.js');
const bundle = await rolldown({
  input: join(dist, 'react-native.js'),
  platform: 'neutral',
  transform: {
    // Hermes has no async generators (or async iteration syntax); ship them lowered
    // rather than relying on the app's Babel preset.
    target: 'es2017',
    // What Hermes lacks comes from a module of the bundle, not from globals the SDK would
    // install for the whole app (#343).
    inject: {
      'Symbol.asyncIterator': [intrinsics, 'asyncIterator'],
      structuredClone: [intrinsics, 'structuredClone'],
    },
  },
  // package.json declares sideEffects:false; the environment setup is a side effect.
  treeshake: { moduleSideEffects: id => /[\\/]runtime[\\/]react-native-(globals|setup)\.js$/.test(id) },
  plugins: [{
    name: 'react-native',
    resolveId: resolveNative,
    load(id) {
      if (Object.hasOwn(virtual, id)) return virtual[id];
      return undefined;
    },
    transform(code, id) {
      if (id.startsWith('\0')) return undefined;
      inputs[id.startsWith(root) ? id.slice(root.length + 1) : id] = sha(code);
      // Computed dynamic imports only load Node built-ins or staged WASM workers.
      const computed = importExpressions(id, code)
        .filter(node => !(node.source.type === 'Literal' && typeof node.source.value === 'string'));
      if (!computed.length) return undefined;
      let output = code;
      for (const node of computed.sort((a, b) => b.start - a.start)) {
        assert.equal(output.slice(node.start, node.start + 6), 'import', `import expression in ${id}`);
        output = output.slice(0, node.start) + '__zcashUnavailableImport' + output.slice(node.start + 6);
      }
      return { code: output };
    },
  }],
  onLog(level, log) {
    if (log.code === 'CIRCULAR_DEPENDENCY') return;
    // BigInt literals stay as written: Hermes supports BigInt.
    if (log.code === 'TOLERATED_TRANSFORM' && /Big integer literals/.test(log.message)) return;
    throw Error(`${level}: ${log.code} ${log.message}`);
  },
});
function resolveNative(id, importer) {
  if (Object.hasOwn(virtual, id)) return id;
  if (/(^|\/)bindings\.js$/.test(id) || /wasm\/zakura_(lightwire|transparent_address)\.js$/.test(id)) {
    return '\0native-bindings';
  }
  if (importer && !importer.startsWith('\0') && id.startsWith('.')) {
    const path = resolve(importer, '..', id);
    if (path.startsWith(dist + sep)) {
      const relative = path.slice(dist.length + 1).split(sep).join('/');
      if (Object.hasOwn(replaced, relative)) return replaced[relative];
    }
  }
  return undefined;
}
try {
  const result = await bundle.generate({
    format: 'es',
    comments: false,
    inlineDynamicImports: true,
    // The app's native package installs the JSI transport on load; only "not installed"
    // is swallowed (scripts/react-native-native-require.js).
    banner: [
      ...nativeRequireBanner(),
      'const __zcashUnavailableImport = () => Promise.reject(new Error(\'RUNTIME_UNAVAILABLE\'));',
    ].join('\n'),
  });
  assert.equal(result.output.length, 1);
  const [chunk] = result.output;
  assert.deepEqual(chunk.imports, [], `react-native bundle imports ${chunk.imports}`);
  const code = chunk.code;
  assert.deepEqual(importExpressions('index.js', code), [], 'react-native bundle keeps a dynamic import');
  assert.ok(!/import\.meta/.test(code), 'react-native bundle uses import.meta');
  assert.ok(code.includes('The encoded data was not valid for encoding utf-8'), 'react-native setup was tree-shaken');
  assert.ok(!/\bWebAssembly\.(instantiate|compile|Module)\b|\bnew WebAssembly\./.test(code)
    || !/atob\('AGFzbQ/.test(code), 'react-native bundle embeds WebAssembly');
  // The SDK package's WebAssembly (wallet engine, codec capsules) installs with it on React
  // Native too, but the bundle never embeds or loads it, nor any parameter file (#275).
  assert.ok(!/AGFzbQ|\0asm/.test(code), 'react-native bundle embeds WebAssembly bytes');
  assert.ok(!/assets\/(wallet|proving)\/|-capsule\.mjs|\.wasm['"]\s*,\s*import\.meta/.test(code),
    'react-native bundle references the package\'s WebAssembly or parameter files');
  // The browser and WebAssembly worker paths are not shipped to React Native (#381).
  for (const [pattern, what] of [[/\bnew Worker\(/, 'a Worker'], [/\bWebAssembly\.(Module|Memory|instantiate|compile)\b/, 'WebAssembly'],
    [/\bSharedArrayBuffer\b/, 'SharedArrayBuffer'], [/\bcaches\.open\b/, 'Cache Storage'], [/\bacquireArtifacts\b/, 'artifact downloads']]) {
    assert.ok(!pattern.test(code), `react-native bundle carries ${what}`);
  }
  // Top-level await is unsupported by Metro/Hermes.
  {
    const program = parseSync('index.js', code, { sourceType: 'module' }).program;
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(child => walk(child, depth));
      if (/Function|ArrowFunction/.test(node.type ?? '')) return walk(node.body, depth + 1);
      if (node.type === 'AwaitExpression' && depth === 0) throw Error('react-native bundle uses top-level await');
      for (const key of Object.keys(node)) if (key !== 'type') walk(node[key], depth);
    };
    walk(program.body, 0);
  }
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, 'index.js'), code);
  writeFileSync(join(output, 'index.d.ts'), "export * from '../src/index.js';\n");
  writeFileSync(join(output, 'build.json'), JSON.stringify({
    format: 'zcash-js-react-native/1', nativeRevision: revision, sha256: sha(code),
    generatorSha256: sha(readFileSync(import.meta.filename)), inputs,
  }, null, 2) + '\n');
  console.error(`React Native bundle: dist/react-native/index.js (${(code.length / 1024).toFixed(0)} KiB)`);
} finally {
  await bundle.close();
}

// The same glue for Node and browser builds, where a wallet runs on a native engine
// only when the application supplies one (runtime.engine, e.g. the voting engine).
// It replaces the stub scripts/build.js writes; the engine reaches the glue's
// stateless calls through useNativeTransport.
const glueBundle = await rolldown({
  input: '\0native-glue',
  platform: 'neutral',
  plugins: [{ name: 'native-glue', resolveId: resolveNative, load: id => Object.hasOwn(virtual, id) ? virtual[id] : undefined }],
  onLog(level, log) {
    if (log.code === 'CIRCULAR_DEPENDENCY') return;
    throw Error(`${level}: ${log.code} ${log.message}`);
  },
});
try {
  const result = await glueBundle.generate({ format: 'es', comments: false, inlineDynamicImports: true });
  assert.equal(result.output.length, 1);
  const [chunk] = result.output;
  assert.deepEqual(chunk.imports, [], `native glue imports ${chunk.imports}`);
  writeFileSync(join(dist, 'runtime/native-glue.mjs'),
    `// Native engine glue (scripts/build-react-native.js), for wallets given runtime.engine.\n${chunk.code}`);
  console.error(`Native engine glue: dist/src/runtime/native-glue.mjs (${(chunk.code.length / 1024).toFixed(0)} KiB)`);
} finally {
  await glueBundle.close();
}
