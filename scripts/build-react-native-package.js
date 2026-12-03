// Assemble a React Native package of the SDK's native core from one or more bindings/
// `cargo xtask build-mobile` outputs (for example the Android and the iOS build, made on
// different machines): Android jniLibs, the iOS XCFramework, the C header and a merged
// build receipt. Every output must be a build of the committed bindings/ in the chosen
// variant, and that revision must equal the SDK's pin, so the JS glue in dist/react-native
// and the native library come from one source.
//
// - `--variant wallet` (the default): packages/react-native, @zcashlabs/zcash.js-native.
// - `--variant voting`: packages/react-native-voting, @zcashlabs/zcash.js-native-voting,
//   the wallet with shielded voting for @zcashlabs/zcash.js-voting (`build-mobile
//   --variant voting`). Only its package.json is committed: every other file is copied
//   from packages/react-native here. The voting library has the same file names, header
//   and XCFramework, so the same CMake, Gradle and CocoaPods files load it.
//
//   node scripts/build-react-native-package.js [--variant voting] [--require android,ios] OUTPUT...
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkCompanionPackages, nativeSource, verifyMobileBuild } from './build-native-wallet.js';
import { PACKAGES, PLATFORMS, VARIANTS, checkReactNativePackage, oneLine, packageSources } from './check-react-native-package.js';

const root = resolve(import.meta.dirname, '..');

export function buildReactNativePackage({ base = root, outputs: paths, variant = 'wallet', require: required = [] }) {
  assert.ok(VARIANTS.includes(variant), `unknown variant ${variant}: use ${VARIANTS.join(' or ')}`);
  assert.ok(paths?.length, 'no mobile build outputs');
  const pkg = join(base, PACKAGES[variant]);
  const { name: packageName } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  const version = checkCompanionPackages(base);
  const sdk = JSON.parse(readFileSync(join(base, 'dist/react-native/build.json'), 'utf8'));
  const { revision } = nativeSource({ root: base, requireClean: false });
  assert.equal(sdk.nativeRevision, revision, 'dist/react-native was built from a different bindings/ revision; rebuild the SDK');

  const platforms = Object.fromEntries(Object.entries(PLATFORMS).map(([name, paths]) => [name, paths.output.slice(0, -1)]));
  const targets = Object.fromEntries(Object.entries(PLATFORMS).map(([name, paths]) => [name, paths.package.slice(0, -1)]));
  const outputs = paths.map(path => resolve(path));
  const receipts = outputs.map(output => {
    // Receipts from before the voting variant carry none: those are wallet builds.
    const built = JSON.parse(readFileSync(join(output, 'native-build.json'), 'utf8')).variant ?? 'wallet';
    assert.equal(built, variant, `${output} is a ${built} build, not ${variant}; `
      + (variant === 'wallet' ? 'package it as @zcashlabs/zcash.js-native-voting with --variant voting'
        : 'build it with `cargo xtask build-mobile --variant voting`'));
    return verifyMobileBuild(output, { revision, variant });
  });
  const sources = {};
  for (const output of outputs) {
    for (const [platform, path] of Object.entries(platforms)) {
      if (!existsSync(join(output, path))) continue;
      assert.ok(!sources[platform], `${platform} artifacts in both ${sources[platform]} and ${output}`);
      sources[platform] = output;
    }
  }
  assert.ok(Object.keys(sources).length, 'the mobile outputs have neither android nor ios artifacts');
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
  if (variant !== 'wallet') {
    // Everything but package.json is packages/react-native's, copied as it is now.
    const wallet = join(base, PACKAGES.wallet);
    for (const entry of readdirSync(pkg)) if (entry !== 'package.json') rmSync(join(pkg, entry), { recursive: true, force: true });
    for (const path of packageSources(wallet)) {
      mkdirSync(dirname(join(pkg, path)), { recursive: true });
      cpSync(join(wallet, path), join(pkg, path));
    }
  }
  for (const [platform, output] of Object.entries(sources)) {
    cpSync(join(output, platforms[platform]), join(pkg, targets[platform]), { recursive: true });
  }
  cpSync(join(outputs[0], 'include/zakura_native.h'), join(pkg, 'include/zakura_native.h'));
  cpSync(join(base, 'licenses'), join(pkg, 'licenses'), { recursive: true });

  // One receipt for the package: the shared identity and variant, every artifact and
  // target, and each output's own receipt (its tools, such as the NDK or Xcode, and its
  // dependency graph) under `builds`.
  const [first] = receipts;
  for (const [index, receipt] of receipts.entries()) {
    for (const key of ['tree', 'lockSha256', 'abiVersion', 'androidApi']) {
      assert.deepEqual(receipt[key], first[key], `${outputs[index]}: ${key} differs from ${outputs[0]}`);
    }
  }
  const merged = receipts.length === 1 ? { ...first, variant } : {
    format: first.format, abiVersion: first.abiVersion, variant, revision, tree: first.tree,
    lockSha256: first.lockSha256, androidApi: first.androidApi,
    targets: [...new Set(receipts.flatMap(receipt => receipt.targets ?? []))].sort(),
    artifacts: Object.fromEntries(receipts.flatMap(receipt => Object.entries(receipt.artifacts)).sort(([a], [b]) => a.localeCompare(b))),
    builds: receipts,
  };
  writeFileSync(join(pkg, 'native-build.json'), `${JSON.stringify(merged, null, 2)}\n`);
  // The prepack guard, on what was just assembled.
  checkReactNativePackage({ base, variant, require: required });

  const files = dir => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
  const nativeFiles = Object.values(targets).filter(path => existsSync(join(pkg, path))).flatMap(path => files(join(pkg, path)));
  console.error(`${packageName} ${version}, ${variant} build: ${Object.keys(sources).join(' + ')}, `
    + `${nativeFiles.length} native files from ${revision} `
    + `(${nativeFiles.map(path => relative(pkg, path)).filter(path => path.endsWith('.so')).join(', ') || 'no Android libraries'})`);
  return merged;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A one-line reason and exit status 1, not a stack trace: the causes are the inputs.
  try {
    const { values: options, positionals } = parseArgs({ allowPositionals: true,
      options: { require: { type: 'string' }, variant: { type: 'string', default: 'wallet' } } });
    if (!positionals.length) {
      throw new Error('usage: node scripts/build-react-native-package.js [--variant voting] [--require android,ios] MOBILE_BUILD_OUTPUT...');
    }
    buildReactNativePackage({ outputs: positionals, variant: options.variant,
      require: options.require?.split(',').map(platform => platform.trim()) ?? [] });
  } catch (error) {
    console.error(`React Native package not built: ${oneLine(error)}`);
    process.exitCode = 1;
  }
}
