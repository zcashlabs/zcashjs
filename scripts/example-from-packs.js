// Point the React Native example at packed tarballs instead of this repository, the way
// an app installs the SDK and the native package from npm: rewrites
// examples/react-native/package.json so @zcashlabs/zcash.js and
// @zcashlabs/zcash.js-native are `file:` dependencies on the .tgz files `npm pack` wrote
// to PACKS (named <scope>-<name>-<version>.tgz). With --expo, it also moves the example to
// that Expo SDK release line (then run `npx expo install --fix` after `npm install` to
// align React Native and the expo-* modules with it). CI's React Native workflow uses it.
//
//   node scripts/example-from-packs.js PACKS [--expo 58]
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');

/** The tarball `npm pack` names for a package: @scope/name@version -> scope-name-version.tgz. */
export const tarball = (name, version) => `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;

export function exampleFromPacks({ packs, expo, example = join(root, 'examples/react-native'), version } = {}) {
  assert.ok(packs, 'usage: node scripts/example-from-packs.js PACKS [--expo SDK]');
  version ??= JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const path = join(example, 'package.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  for (const name of ['@zcashlabs/zcash.js', '@zcashlabs/zcash.js-native']) {
    assert.ok(manifest.dependencies[name], `the example does not depend on ${name}`);
    const file = resolve(packs, tarball(name, version));
    assert.ok(existsSync(file), `no ${file}: run npm pack --pack-destination ${packs} for ${name}`);
    manifest.dependencies[name] = `file:${file}`;
  }
  if (expo) {
    assert.match(String(expo), /^\d+$/, `--expo takes an Expo SDK major version, not ${expo}`);
    manifest.dependencies.expo = `~${expo}.0.0`;
  }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest.dependencies;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals: [packs] } = parseArgs({ allowPositionals: true, options: { expo: { type: 'string' } } });
  console.log(exampleFromPacks({ packs, expo: values.expo }));
}
