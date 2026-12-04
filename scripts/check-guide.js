import { readFile, writeFile, mkdtemp, rm, cp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expoFetch, platformConfigs } from './react-native-types/configs.js';
import { BARE_METRO_SETTING } from './example-from-packs.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const book = join(root, 'docs/api');
const summary = await readFile(join(book, 'SUMMARY.md'), 'utf8');
const pages = [...summary.matchAll(/^- \[.+?\]\(([^)]+\.md)\)$/gm)].map(match => join(book, match[1]));
// Package READMEs outside the guide whose examples are checked too.
pages.push(join(root, 'packages/voting/README.md'), join(root, 'packages/voting-engine/README.md'),
  join(root, 'packages/sapling-params/README.md'), join(root, 'packages/react-native/README.md'));
const temporary = await mkdtemp(join(tmpdir(), 'zcash-guide-'));
const format = diagnostics => ts.formatDiagnosticsWithColorAndContext(diagnostics, {
  getCurrentDirectory: () => root, getCanonicalFileName: name => name, getNewLine: () => '\n',
});
const packages = {
  '@zcashlabs/zcash.js-voting': [resolve(root, 'packages/voting/index.d.ts')],
  '@zcashlabs/zcash.js-voting/engine': [resolve(root, 'packages/voting/engine/index.d.ts')],
  '@zcashlabs/zcash.js-voting-engine': [resolve(root, 'packages/voting-engine/index.d.ts')],
  '@zcashlabs/zcash.js-sapling-params': [resolve(root, 'packages/sapling-params/index.d.ts')],
  '@zcashlabs/zcash.js-native': [resolve(root, 'packages/react-native/index.d.ts')],
};
try {
  // Every ```ts block compiles against the sources with the default libs. A block fenced
  // ```ts react-native also compiles as a React Native app sees it (#331): under
  // @react-native/typescript-config, without the DOM lib, against the declarations the
  // build ships.
  const files = [];
  const reactNative = [];
  for (const page of pages) {
    const markdown = await readFile(page, 'utf8');
    const blocks = markdown.matchAll(/^```(?:ts|typescript)( react-native)?\n([\s\S]*?)^```/gm);
    for (const [index, match] of [...blocks].entries()) {
      const file = join(temporary, `${relative(root, page).replaceAll(/[\\/]/g, '_')}-${index + 1}.ts`);
      await writeFile(file, `export {};\n${match[2]}`);
      files.push(file);
      if (match[1]) reactNative.push(file);
    }
  }
  // The Metro setting a bare React Native app needs is the one CI bundles a bare app with
  // (scripts/example-from-packs.js --bare), and sits under `transformer`: under `resolver`
  // Metro ignores it and the app fails to bundle (#433).
  const metro = [];
  for (const page of pages) {
    const markdown = await readFile(page, 'utf8');
    for (const [, section] of markdown.matchAll(/(\w+)(?:\.|: \{ )allowOptionalDependencies/g)) {
      if (section !== 'transformer') throw Error(`${relative(root, page)}: ${section}.allowOptionalDependencies is not a Metro setting; use transformer`);
    }
    for (const [, block] of markdown.matchAll(/^ *```js\n([\s\S]*?)^ *```/gm)) {
      if (!block.includes('allowOptionalDependencies')) continue;
      if (!block.includes(`${BARE_METRO_SETTING},`)) throw Error(`${relative(root, page)}: a metro.config.js example without \`${BARE_METRO_SETTING}\`, the setting CI bundles a bare app with`);
      metro.push(page);
    }
  }
  for (const page of ['docs/api/installation.md', 'packages/react-native/README.md']) {
    if (!metro.includes(join(root, page))) throw Error(`${page} no longer shows the bare app's metro.config.js setting`);
  }
  if (!files.length) throw Error('No guide examples found');
  if (!reactNative.length) throw Error('No React Native examples found');
  const program = ts.createProgram([...files, expoFetch], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true, noEmit: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    paths: { '@zcashlabs/zcash.js': [resolve(root, 'src/index.ts')],
      '@zcashlabs/zcash.js/testing': [resolve(root, 'src/testing.ts')], ...packages },
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) throw Error(format(diagnostics));

  // The package's declarations, emitted as the build does, for its React Native entry.
  const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw Error(format([diagnostic])); },
  });
  const declarations = join(temporary, 'declarations');
  const emitted = ts.createProgram(config.fileNames, {
    ...config.options, outDir: declarations, emitDeclarationOnly: true,
  }).emit();
  if (emitted.emitSkipped) throw Error(format(emitted.diagnostics));
  for (const name of await readdir(join(root, 'src/runtime'))) {
    if (name.endsWith('.d.mts')) await cp(join(root, 'src/runtime', name), join(declarations, 'src/runtime', name));
  }
  const native = platformConfigs['react-native'];
  const mobile = ts.createProgram([...reactNative, ...native.files], {
    ...native.options,
    paths: { '@zcashlabs/zcash.js': [join(declarations, 'src/react-native.d.ts')], ...packages },
  });
  const mobileDiagnostics = ts.getPreEmitDiagnostics(mobile);
  if (mobileDiagnostics.length) throw Error(format(mobileDiagnostics));
  console.log(`Checked ${files.length} displayed TypeScript examples across ${pages.length} pages,`
    + ` ${reactNative.length} of them also under React Native's config.`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
