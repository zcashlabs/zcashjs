// The fetch options typecheck with expo/fetch, the global fetch and undici's under the
// configs apps use, against the built package types (#331). Run after `npm run build`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expoFetch, platformConfigs } from '../../scripts/react-native-types/configs.js';

const root = resolve(import.meta.dirname, '../..');
const fixture = name => join(import.meta.dirname, 'fetch-types', name);
const built = {
  'react-native': join(root, 'dist/react-native/index.d.ts'),
  dom: join(root, 'dist/src/index.d.ts'),
};
const base = {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true, noEmit: true, skipLibCheck: true, types: [],
};
const configs = {
  ...platformConfigs,
  // No `lib`: the default libs, DOM included.
  dom: { options: base, files: [expoFetch] },
  // Node's own types, without DOM: the global fetch is undici's.
  node: { options: { ...base, lib: ['lib.es2022.d.ts'], types: ['node'] }, files: [] },
};

// Each program resolves the package by its own name, through its `exports`, like an app.
function check(config, names, entry) {
  const { options, files } = configs[config];
  const roots = names.map(fixture);
  const resolved = ts.resolveModuleName('@zcashlabs/zcash.js', roots[0], options, ts.sys).resolvedModule;
  assert.equal(resolved?.resolvedFileName, entry, `${config} resolves the package to ${entry}`);
  const program = ts.createProgram([...roots, ...files], options);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
    getCurrentDirectory: () => root, getCanonicalFileName: name => name, getNewLine: () => '\n',
  }));
}

test('the built package types exist', () => {
  for (const file of Object.values(built)) assert.ok(existsSync(file), `${file} is missing: run npm run build`);
});
test('expo/fetch and the global fetch typecheck under React Native\'s config (no DOM)', () => {
  check('react-native', ['expo.ts', 'global.ts', 'rejected.ts'], built['react-native']);
});
test('expo/fetch and the global fetch typecheck under Expo\'s config', () => {
  check('expo', ['expo.ts', 'global.ts', 'rejected.ts'], built['react-native']);
});
test('expo/fetch and the global fetch typecheck under the default (DOM) libs', () => {
  check('dom', ['expo.ts', 'global.ts', 'undici.ts', 'rejected.ts'], built.dom);
});
test('Node\'s global fetch and undici\'s typecheck under Node\'s types (no DOM)', () => {
  check('node', ['global.ts', 'undici.ts', 'rejected.ts'], built.dom);
});
