// React Native 0.87+'s own AbortController/AbortSignal (src/private/webapis/dom/abort-api,
// installed as the globals by Libraries/Core/setUpXHR.js), transformed by React Native's
// Babel preset into CommonJS, as Metro does. The simulated and Hermes runs install it instead
// of a hand-written model, so they see its real `AbortSignal.any`, which holds dependents
// strongly (#301). Cached under build/: the react-native package and the Babel preset come
// from npm on first use.
//
//   node tests/react-native/rn-abort-api.mjs [RN_VERSION] [RN_ROOT]   prints the output directory
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
export const RN_ABORT_API_VERSION = '0.88.1';

const npm = (args, cwd) => execFileSync('npm', args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] });

/** The Babel preset install test-hermes.sh also uses (build/hermes-check/babel/VERSION). */
export function babelModules(version) {
  const dir = join(root, 'build/hermes-check/babel', version);
  if (!existsSync(join(dir, 'node_modules/@react-native/babel-preset'))) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"private":true}\n');
    npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '@babel/core@7', `@react-native/babel-preset@${version}`], dir);
  }
  return join(dir, 'node_modules');
}

/** The react-native package's sources (only src/private is extracted). */
function reactNativeSources(version) {
  const dir = join(root, 'build/rn-abort-api', version);
  const rn = join(dir, 'rn');
  if (!existsSync(join(rn, 'src/private/webapis/dom/abort-api/AbortSignal.js'))) {
    rmSync(rn, { recursive: true, force: true });
    mkdirSync(rn, { recursive: true });
    npm(['pack', `react-native@${version}`, '--silent'], dir);
    execFileSync('tar', ['-xzf', join(dir, `react-native-${version}.tgz`), '-C', rn, '--strip-components=1', 'package/src/private']);
  }
  return rn;
}

/**
 * Transform the abort-api and its imports into OUT (CommonJS). The feature flags module,
 * which reaches React Native's native modules, is replaced by its defaults for the one flag
 * EventTarget reads.
 * @returns the directory holding webapis/dom/abort-api/{AbortController,AbortSignal}.js
 */
export function rnAbortApi(version = RN_ABORT_API_VERSION, rnRoot) {
  const out = join(root, 'build/rn-abort-api', version, 'cjs');
  const marker = join(out, 'webapis/dom/abort-api/AbortSignal.js');
  if (existsSync(marker)) return out;
  const source = join(rnRoot ?? reactNativeSources(version), 'src/private');
  if (!existsSync(join(source, 'webapis/dom/abort-api/AbortSignal.js'))) {
    throw new Error(`react-native ${version} has no src/private/webapis/dom/abort-api (React Native 0.87+)`);
  }
  const modules = babelModules(version);
  const babelRequire = createRequire(join(modules, 'noop.js'));
  const babel = babelRequire('@babel/core');
  const preset = babelRequire.resolve('@react-native/babel-preset');
  const flags = join(source, 'featureflags/ReactNativeFeatureFlags.js');
  const staged = `${out}.tmp`;
  rmSync(staged, { recursive: true, force: true });
  const pending = [join(source, 'webapis/dom/abort-api/AbortController.js'), join(source, 'webapis/dom/abort-api/AbortSignal.js')];
  const seen = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const target = join(staged, relative(source, file));
    mkdirSync(dirname(target), { recursive: true });
    if (file === flags) {
      writeFileSync(target, "'use strict';\nexports.enableNativeEventTargetEventDispatching = () => false;\n");
      continue;
    }
    const code = readFileSync(file, 'utf8');
    // Runtime imports only: `import type` is erased.
    for (const [, spec] of code.matchAll(/(?:^import(?!\s+type\b)[^;]*?from\s+|require\()\s*'(\.[^']+)'/gm)) {
      pending.push(resolve(dirname(file), spec.endsWith('.js') ? spec : `${spec}.js`));
    }
    const { code: transformed } = babel.transformSync(code, {
      filename: file, babelrc: false, configFile: false, sourceType: 'module',
      presets: [[preset, { unstable_transformProfile: 'hermes-stable', enableBabelRuntime: false, dev: false }]],
    });
    writeFileSync(target, transformed);
  }
  writeFileSync(join(staged, 'package.json'), '{"type":"commonjs"}\n');
  rmSync(out, { recursive: true, force: true });
  execFileSync('mv', [staged, out]);
  return out;
}

/** Install the abort-api as React Native does: AbortController and AbortSignal_public. */
export function installRnAbortApi(dir) {
  const load = createRequire(pathToFileURL(join(dir, 'noop.js')));
  const { AbortController } = load('./webapis/dom/abort-api/AbortController.js');
  const { AbortSignal_public: AbortSignal } = load('./webapis/dom/abort-api/AbortSignal.js');
  Object.defineProperties(globalThis, {
    AbortController: { value: AbortController, configurable: true, writable: true },
    AbortSignal: { value: AbortSignal, configurable: true, writable: true },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  console.log(rnAbortApi(process.argv[2] || RN_ABORT_API_VERSION, process.argv[3] ? resolve(process.argv[3]) : undefined));
}
