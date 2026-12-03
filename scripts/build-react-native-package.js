// Assemble packages/react-native (@zcashlabs/zcash.js-native) from one or more bindings/
// `cargo xtask build-mobile` outputs (for example the Android and the iOS build, made on
// different machines): Android jniLibs, the iOS XCFramework, the C header and a merged
// build receipt. Every output must be a wallet build of the committed bindings/, and that
// revision must equal the SDK's pin, so the JS glue in dist/react-native and the native
// library come from one source.
//
//   node scripts/build-react-native-package.js [--require android,ios] OUTPUT...
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkCompanionPackages, nativeSource, verifyMobileBuild } from './build-native-wallet.js';
import { PLATFORMS, checkReactNativePackage } from './check-react-native-package.js';

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: { require: { type: 'string' } } });
assert.ok(positionals.length, 'usage: node scripts/build-react-native-package.js [--require android,ios] MOBILE_BUILD_OUTPUT...');
const root = resolve(import.meta.dirname, '..');
const pkg = join(root, 'packages/react-native');
const version = checkCompanionPackages(root);
const sdk = JSON.parse(readFileSync(join(root, 'dist/react-native/build.json'), 'utf8'));
const { revision } = nativeSource({ requireClean: false });
assert.equal(sdk.nativeRevision, revision, 'dist/react-native was built from a different bindings/ revision; rebuild the SDK');

const platforms = Object.fromEntries(Object.entries(PLATFORMS).map(([name, paths]) => [name, paths.output.slice(0, -1)]));
const targets = Object.fromEntries(Object.entries(PLATFORMS).map(([name, paths]) => [name, paths.package.slice(0, -1)]));
const outputs = positionals.map(path => resolve(path));
const receipts = outputs.map(output => verifyMobileBuild(output, { revision, variant: 'wallet' }));
const sources = {};
for (const output of outputs) {
  for (const [platform, path] of Object.entries(platforms)) {
    if (!existsSync(join(output, path))) continue;
    assert.ok(!sources[platform], `${platform} artifacts in both ${sources[platform]} and ${output}`);
    sources[platform] = output;
  }
}
assert.ok(Object.keys(sources).length, 'the mobile outputs have neither android nor ios artifacts');
const required = options.require?.split(',').map(platform => platform.trim()) ?? [];
for (const platform of required) assert.ok(sources[platform], `no ${platform} build among the mobile outputs`);
const header = readFileSync(join(outputs[0], 'include/zakura_native.h'));
for (const output of outputs.slice(1)) {
  assert.ok(header.equals(readFileSync(join(output, 'include/zakura_native.h'))), `${output}: a different zakura_native.h`);
}

// Start from no native files: libraries left by an earlier build (or an older library
// name) must not ship beside the ones this receipt describes.
for (const target of [...Object.values(targets), 'native-build.json', 'licenses']) {
  rmSync(join(pkg, target), { recursive: true, force: true });
}
for (const [platform, output] of Object.entries(sources)) {
  cpSync(join(output, platforms[platform]), join(pkg, targets[platform]), { recursive: true });
}
cpSync(join(outputs[0], 'include/zakura_native.h'), join(pkg, 'include/zakura_native.h'));
cpSync(join(root, 'licenses'), join(pkg, 'licenses'), { recursive: true });

// One receipt for the package: the shared identity, every artifact and target, and
// each output's own receipt (its tools, such as the NDK or Xcode, and its dependency
// graph) under `builds`.
const [first] = receipts;
for (const [index, receipt] of receipts.entries()) {
  for (const key of ['tree', 'lockSha256', 'abiVersion', 'androidApi']) {
    assert.deepEqual(receipt[key], first[key], `${outputs[index]}: ${key} differs from ${outputs[0]}`);
  }
}
const merged = receipts.length === 1 ? first : {
  format: first.format, abiVersion: first.abiVersion, variant: first.variant ?? 'wallet', revision, tree: first.tree,
  lockSha256: first.lockSha256, androidApi: first.androidApi,
  targets: [...new Set(receipts.flatMap(receipt => receipt.targets ?? []))].sort(),
  artifacts: Object.fromEntries(receipts.flatMap(receipt => Object.entries(receipt.artifacts)).sort(([a], [b]) => a.localeCompare(b))),
  builds: receipts,
};
writeFileSync(join(pkg, 'native-build.json'), `${JSON.stringify(merged, null, 2)}\n`);
// The prepack guard, on what was just assembled.
checkReactNativePackage({ base: root, require: required });

const files = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : [path];
});
const nativeFiles = Object.values(targets).filter(path => existsSync(join(pkg, path))).flatMap(path => files(join(pkg, path)));
console.error(`@zcashlabs/zcash.js-native ${version}: ${Object.keys(sources).join(' + ')}, ${nativeFiles.length} native files `
  + `from ${revision} (${nativeFiles.map(path => relative(pkg, path)).filter(path => path.endsWith('.so')).join(', ') || 'no Android libraries'})`);
