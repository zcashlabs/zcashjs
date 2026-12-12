// Point a React Native app at packed tarballs instead of this repository, the way an app
// installs the SDK and a native package from npm. CI's React Native workflow uses it.
//
//   node scripts/example-from-packs.js PACKS [--expo 58] [--native android|ios|voting|voting-android|voting-ios]
//   node scripts/example-from-packs.js PACKS --bare APP
//   node scripts/example-from-packs.js --check-metro APP
//
// PACKS holds the .tgz files `npm pack` wrote (named <scope>-<name>-<version>.tgz).
//
// The Expo example (examples/react-native): rewrites its package.json so the SDK and the
// native package are `file:` dependencies on their tarballs. --native swaps the
// two-platform @zcashlabs/zcash.js-native for another native package, under its own name:
// its -android or -ios build, or the voting build (-native-voting, or its -android or -ios
// build) together with @zcashlabs/zcash.js-voting. app.json's plugin entry names the same
// package. With --expo, it also moves the example to that Expo SDK release line (then run
// `npx expo install --fix` after `npm install` to align React Native and the expo-*
// modules with it).
//
// --bare: a React Native app made by `npx @react-native-community/cli init` (no Expo, the
// community CLI's autolinking) gets the SDK and @zcashlabs/zcash.js-native tarballs as
// dependencies, the settings the docs give a bare app (Metro's allowOptionalDependencies,
// the 64-bit Android ABIs; docs/api/platforms.md), and an App.tsx that runs the example's
// offline checks (examples/react-native/checks, as e2e/offline.yaml expects them).
//
// --check-metro: after `npm install`, checks the Metro setting --bare wrote (and the docs give)
// is an option of the Metro the app installed, in the section it sits in (#433).
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const SDK = '@zcashlabs/zcash.js';
const NATIVE = '@zcashlabs/zcash.js-native';
const VOTING = '@zcashlabs/zcash.js-voting';
const VOTING_ENGINE = '@zcashlabs/zcash.js-voting-engine';
const VOTING_NATIVES = ['', '-android', '-ios'].map(suffix => `${NATIVE}-voting${suffix}`);

/** The tarball `npm pack` names for a package: @scope/name@version -> scope-name-version.tgz. */
export const tarball = (name, version) => `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;

/**
 * The Metro setting the docs give a bare app (docs/api/installation.md, platforms.md,
 * packages/react-native/README.md; scripts/check-guide.js holds them to it), which --bare
 * writes into the app's metro.config.js. It belongs under `transformer`: Metro has no
 * `resolver.allowOptionalDependencies`, and before Metro 0.87 (React Native 0.88)
 * `transformer.allowOptionalDependencies` defaults to false (#433). @react-native/metro-config
 * turns it on, so the template app bundles whatever the setting says: --check-metro is what
 * checks it, against the installed Metro's own options.
 */
export const BARE_METRO_SETTING = 'transformer: { allowOptionalDependencies: true }';

/** The packages each --native choice installs in place of @zcashlabs/zcash.js-native: the native package first. */
export const NATIVE_SETS = Object.freeze({
  all: [NATIVE],
  android: [`${NATIVE}-android`],
  ios: [`${NATIVE}-ios`],
  voting: [`${NATIVE}-voting`, VOTING],
  'voting-android': [`${NATIVE}-voting-android`, VOTING],
  'voting-ios': [`${NATIVE}-voting-ios`, VOTING],
});

/**
 * Fails unless every option `setting` sets is one Metro has, in the same section: a key in
 * metro-config's defaults (getDefaultConfig.getDefaultValues), from the metro-config the app's
 * @react-native/metro-config loads. CI runs it on the bare app after `npm install`.
 */
export function checkMetroSetting(app, setting = BARE_METRO_SETTING) {
  const preset = createRequire(join(app, 'package.json')).resolve('@react-native/metro-config/package.json');
  const metro = createRequire(preset);
  const { version } = metro('metro-config/package.json');
  const defaults = metro('metro-config').getDefaultConfig.getDefaultValues(app);
  const options = new Function(`return { ${setting} };`)();
  for (const [section, values] of Object.entries(options)) {
    for (const name of Object.keys(values)) {
      assert.ok(Object.hasOwn(defaults[section] ?? {}, name),
        `${section}.${name} is not a Metro option (metro-config ${version}, ${dirname(preset)})`);
    }
  }
  return `${setting}: Metro options (metro-config ${version})`;
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

function packed(packs, name, version) {
  const file = resolve(packs, tarball(name, version));
  assert.ok(existsSync(file), `no ${file}: run npm pack --pack-destination ${packs} for ${name}`);
  return `file:${file}`;
}

export function exampleFromPacks({ packs, expo, native = 'all', example = join(root, 'examples/react-native'), version } = {}) {
  assert.ok(packs, 'usage: node scripts/example-from-packs.js PACKS [--expo SDK] [--native SET]');
  assert.ok(Object.hasOwn(NATIVE_SETS, native), `--native takes one of ${Object.keys(NATIVE_SETS).join(', ')}, not ${native}`);
  if (expo !== undefined) assert.match(String(expo), /^\d+$/, `--expo takes an Expo SDK major version, not ${expo}`);
  const names = NATIVE_SETS[native];
  version ??= readJson(join(root, 'package.json')).version;
  const path = join(example, 'package.json'), appPath = join(example, 'app.json');
  const manifest = readJson(path), app = readJson(appPath);
  for (const name of [SDK, NATIVE]) assert.ok(manifest.dependencies[name], `the example does not depend on ${name}`);
  const plugins = app.expo?.plugins ?? [];
  const plugin = plugins.findIndex(entry => (Array.isArray(entry) ? entry[0] : entry) === NATIVE);
  assert.ok(plugin >= 0, `the example's app.json has no ${NATIVE} plugin`);

  const dependencies = { ...manifest.dependencies };
  delete dependencies[NATIVE];
  for (const name of [SDK, ...names]) dependencies[name] = packed(packs, name, version);
  if (expo !== undefined) dependencies.expo = `~${expo}.0.0`;
  // The voting package's own dependency (its engine) and its optional peers the app does not
  // install, resolved from their tarballs as npm resolves them from the registry once they are
  // published: npm fetches an optional peer's manifest while placing @zcashlabs/zcash.js-voting
  // beside the SDK (which peers the same packages), and fails (ERESOLVE, "Found: ...@undefined")
  // on one the registry does not have yet (#453). Overrides install nothing themselves.
  if (names.includes(VOTING)) {
    manifest.overrides = Object.fromEntries([VOTING_ENGINE, ...VOTING_NATIVES.filter(name => !names.includes(name))]
      .map(name => [name, packed(packs, name, version)]));
  }
  manifest.dependencies = Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  // The config plugin of the native package installed: each native package ships it.
  plugins[plugin] = Array.isArray(plugins[plugin]) ? [names[0], ...plugins[plugin].slice(1)] : names[0];
  writeJson(path, manifest);
  writeJson(appPath, app);
  return manifest.dependencies;
}

// What `pattern` matches in a file, replaced; fails if it is not there: a template that
// changed shape must fail the job, not build without the setting.
function rewritten(path, pattern, replacement, what) {
  const text = readFileSync(path, 'utf8');
  assert.match(text, pattern, `${path}: cannot set ${what} (the template changed?)`);
  return [path, text.replace(pattern, replacement)];
}

const BARE_APP = `// Written by scripts/example-from-packs.js --bare: the example's offline checks in a
// bare React Native app, with the SDK and @zcashlabs/zcash.js-native as an app installs them.
import { useEffect, useState } from 'react';
import { ScrollView, Text } from 'react-native';
import { noBackupDirectory } from '@zcashlabs/zcash.js-native';
import * as zcash from '@zcashlabs/zcash.js';
import { checks } from './checks';

export default function App() {
  const [lines, setLines] = useState<string[]>(['Running…']);
  const [result, setResult] = useState<string | undefined>(undefined);
  useEffect(() => {
    const add = (line: string) => {
      console.log(\`[zcash-bare] \${line}\`);
      setLines(previous => [...previous, line]);
    };
    Promise.resolve().then(() => checks(zcash, noBackupDirectory(), add))
      .then(() => setResult('All checks passed'))
      .catch((error: any) => {
        const text = \`FAILED: \${error?.code ?? ''} \${error?.message ?? error}\`;
        console.log(\`[zcash-bare] \${text}\\n\${error?.stack ?? ''}\`);
        setResult(text);
      });
  }, []);
  return (
    <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 64 }}>
      {lines.map((line, index) => <Text key={index}>{line}</Text>)}
      {result && <Text testID="result">{result}</Text>}
    </ScrollView>
  );
}
`;

export function bareAppFromPacks({ packs, app, version } = {}) {
  assert.ok(packs && app, 'usage: node scripts/example-from-packs.js PACKS --bare APP');
  version ??= readJson(join(root, 'package.json')).version;
  const path = join(app, 'package.json');
  const manifest = readJson(path);
  assert.ok(manifest.dependencies?.['react-native'], `${app} is not a React Native app`);
  assert.ok(!manifest.dependencies.expo, `${app} is an Expo app: --bare is for the community CLI's template`);
  for (const name of [SDK, NATIVE]) manifest.dependencies[name] = packed(packs, name, version);
  const edits = [
    // The native packages are optional dependencies of the SDK (docs/api/platforms.md).
    rewritten(join(app, 'metro.config.js'), /^const config = \{\};$/m,
      `const config = {\n  ${BARE_METRO_SETTING},\n};`, 'transformer.allowOptionalDependencies'),
    // The native library ships arm64-v8a and x86_64 only.
    rewritten(join(app, 'android/gradle.properties'), /^reactNativeArchitectures=.*$/m,
      'reactNativeArchitectures=arm64-v8a,x86_64', 'reactNativeArchitectures'),
  ];
  writeJson(path, manifest);
  for (const [file, text] of edits) writeFileSync(file, text);
  cpSync(join(root, 'examples/react-native/checks'), join(app, 'checks'), { recursive: true });
  writeFileSync(join(app, 'App.tsx'), BARE_APP);
  return manifest.dependencies;
}

// The path as run, resolved as Node resolves the module's own URL: through symlinks (macOS's /var
// is /private/var), or the script would silently do nothing (#453).
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const { values, positionals: [packs, ...rest] } = parseArgs({
    allowPositionals: true,
    options: { expo: { type: 'string' }, native: { type: 'string' }, bare: { type: 'string' }, 'check-metro': { type: 'string' } },
  });
  assert.equal(rest.length, 0, `unexpected arguments: ${rest.join(' ')}`);
  if (values['check-metro'] !== undefined) {
    assert.ok(packs === undefined && Object.keys(values).length === 1, '--check-metro takes only the app');
    console.log(checkMetroSetting(resolve(values['check-metro'])));
  } else if (values.bare !== undefined) {
    assert.ok(values.expo === undefined && values.native === undefined, '--bare takes no --expo or --native');
    console.log(bareAppFromPacks({ packs, app: resolve(values.bare) }));
  } else {
    console.log(exampleFromPacks({ packs, expo: values.expo, native: values.native }));
  }
}
