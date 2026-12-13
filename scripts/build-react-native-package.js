// Assemble the React Native packages of the SDK's native core from one or more bindings/
// `cargo xtask build-mobile` outputs (for example the Android and the iOS build, made on
// different machines): Android jniLibs, the iOS XCFramework, the C header and a merged
// build receipt. Every output must be a build of the committed bindings/ in the chosen
// variant, and that revision must equal the SDK's pin, so the JS glue in dist/react-native
// and the native library come from one source.
//
// One run writes, for its variant, the package for both platforms, the package of each
// platform among the outputs, and the symbols package (see
// scripts/check-react-native-package.js):
// - `--variant wallet` (the default): packages/react-native (@zcashlabs/zcash.js-native),
//   packages/react-native-android, packages/react-native-ios and
//   packages/react-native-symbols;
// - `--variant voting`: packages/react-native-voting (@zcashlabs/zcash.js-native-voting,
//   the wallet with shielded voting for @zcashlabs/zcash.js-voting, from `build-mobile
//   --variant voting`) and its -android, -ios and -symbols packages.
// The symbols package holds the libraries' symbol files for crash reporters; no app
// installs it (#291).
// Only packages/react-native has committed sources; every other package commits only its
// package.json and gets the rest copied from packages/react-native here. Every variant's
// libraries have the same file names, header and XCFramework, so the same CMake, Gradle
// and CocoaPods files load them.
//
// The libraries are stripped as they are packed: Android's with llvm-strip
// --strip-unneeded (LLVM_STRIP, llvm-strip on PATH, the NDK's, or rustup's llvm-tools),
// iOS's with llvm-strip --strip-debug. Never Xcode's `strip`: on Rust static archives
// even `strip -S` leaves hundreds of duplicate symbols at the app's link. Each package's native-build.json lists
// the stripped files' SHA-256 and the strip command, and keeps every output's own receipt,
// with the unstripped hashes it verified, under `builds`. --no-strip packs them as built,
// for a local app only: the prepack guard refuses unstripped libraries. The outputs'
// symbol files (symbols/: the unstripped Android libraries and the iOS device archive)
// are never in a native package; `symbols` in its native-build.json records their SHA-256
// and the Android build-ids, which the packed libraries keep. They go, as built, to the
// symbols package, whose native-build.json also lists the stripped libraries under
// `libraries`.
//
// Each package's README.md is packages/react-native's, naming that package (#391).
// With --out DIR the packages are written to DIR/react-native[-voting][-android|-ios|-symbols]
// instead (packages/react-native's committed files copied there too), and nothing in the
// checkout changes: a read-only checkout can be packaged (#391). Each such package gets a
// .zcashjs-checkout file, never packed, naming this checkout: its prepack guard runs this
// checkout's scripts/check-react-native-package.js wherever DIR is (#432).
//
//   node scripts/build-react-native-package.js [--variant voting] [--require android,ios] [--no-strip] [--out DIR] OUTPUT...
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkCompanionPackages, nativeSource, verifyMobileBuild } from './build-native-wallet.js';
import { NATIVE_NOTICES, NATIVE_NOTICES_README, NATIVE_PACKAGES, PLATFORMS, VARIANTS, checkReactNativePackage, checkSymbolsPackage,
  nativePackage, nativeReadme, oneLine, packageSources, symbolsPackage, symbolsReadme }
  from './check-react-native-package.js';

const root = resolve(import.meta.dirname, '..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// The native libraries among the artifacts: what is stripped.
const LIBRARY = { android: /\.so$/, ios: /\.a$/ };
// Beside a package written with --out: the checkout whose check its prepack runs (#432).
export const CHECKOUT_FILE = '.zcashjs-checkout';

/**
 * The strip command for each platform's libraries on this machine, or undefined where
 * there is none: Android's ELF libraries need llvm-strip (LLVM_STRIP, PATH or the
 * NDK's, or rustup's llvm-tools); iOS's static archives take llvm-strip --strip-debug
 * only. Xcode's strip (-S or -x) and llvm-strip --discard-all break Rust archives:
 * duplicate symbols at link, or a binary that fails at run time.
 */
export function stripCommands({ env = process.env, os = process.platform } = {}) {
  const which = name => {
    try {
      return execFileSync(os === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .trim().split('\n')[0] || undefined;
    } catch { return undefined; }
  };
  const ndk = () => [env.ANDROID_NDK_HOME, env.ANDROID_NDK_ROOT, env.ANDROID_NDK_LATEST_HOME, env.ANDROID_NDK]
    .filter(Boolean).flatMap(home => {
      const prebuilt = join(home, 'toolchains/llvm/prebuilt');
      return existsSync(prebuilt) ? readdirSync(prebuilt).map(host => join(prebuilt, host, 'bin/llvm-strip')) : [];
    }).find(path => existsSync(path));
  // rustup component add llvm-tools: the toolchain's own llvm-strip.
  const rustup = () => {
    try {
      const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const lib = join(sysroot, 'lib/rustlib');
      return readdirSync(lib).map(host => join(lib, host, 'bin/llvm-strip')).find(path => existsSync(path));
    } catch { return undefined; }
  };
  const llvm = env.LLVM_STRIP || which('llvm-strip') || ndk() || rustup();
  return {
    android: llvm ? [llvm, '--strip-unneeded'] : undefined,
    ios: llvm ? [llvm, '--strip-debug'] : undefined,
  };
}

/** Strips libraries in place with stripCommands(); returns the command recorded per platform. */
export function systemStrip(commands = stripCommands()) {
  return (platform, path) => {
    const command = commands[platform];
    if (!command) {
      throw new Error(`no strip tool for the ${platform} libraries: `
        + (platform === 'android' ? 'set LLVM_STRIP or ANDROID_NDK_HOME, or put llvm-strip on PATH' : 'set LLVM_STRIP, put llvm-strip on PATH, or run `rustup component add llvm-tools`')
        + ' (or pass --no-strip for a local app)');
    }
    const [tool, ...args] = command;
    execFileSync(tool, [...args, path], { stdio: ['ignore', 'ignore', 'pipe'] });
    return [basename(tool), ...args].join(' ');
  };
}

/**
 * Assembles the variant's packages from `outputs` (see above), in `base`'s packages/, or
 * with `out` in out/<package directory name>. Returns each package written, with its
 * receipt and `path`.
 */
export function buildReactNativePackage({ base = root, outputs: paths, variant = 'wallet', require: required = [], strip = systemStrip(),
  out }) {
  assert.ok(VARIANTS.includes(variant), `unknown variant ${variant}: use ${VARIANTS.join(' or ')}`);
  assert.ok(paths?.length, 'no mobile build outputs');
  const version = checkCompanionPackages(base);
  // The outputs' own receipts first, so a missing or mismatched build is reported as
  // such whatever state dist/ is in.
  const outputs = paths.map(path => resolve(path));
  for (const output of outputs) {
    // Receipts from before the voting variant carry none: those are wallet builds.
    const built = JSON.parse(readFileSync(join(output, 'native-build.json'), 'utf8')).variant ?? 'wallet';
    assert.equal(built, variant, `${output} is a ${built} build, not ${variant}; `
      + (variant === 'wallet' ? 'package it as @zcashlabs/zcash.js-native-voting with --variant voting'
        : 'build it with `cargo xtask build-mobile --variant voting`'));
  }
  const sdk = JSON.parse(readFileSync(join(base, 'dist/react-native/build.json'), 'utf8'));
  const { revision } = nativeSource({ root: base, requireClean: false });
  assert.equal(sdk.nativeRevision, revision, 'dist/react-native was built from a different bindings/ revision; rebuild the SDK');
  const receipts = outputs.map(output => verifyMobileBuild(output, { revision, variant }));
  const sources = {};
  for (const [index, output] of outputs.entries()) {
    for (const [platform, { output: path }] of Object.entries(PLATFORMS)) {
      if (!existsSync(join(output, path))) continue;
      assert.ok(sources[platform] === undefined, `${platform} artifacts in both ${outputs[sources[platform]]} and ${output}`);
      sources[platform] = index;
    }
  }
  assert.ok(Object.keys(sources).length, 'the mobile outputs have neither android nor ios artifacts');
  for (const platform of required) assert.ok(sources[platform] !== undefined, `no ${platform} build among the mobile outputs`);
  const header = readFileSync(join(outputs[0], 'include/zakura_native.h'));
  for (const output of outputs.slice(1)) {
    assert.ok(header.equals(readFileSync(join(output, 'include/zakura_native.h'))), `${output}: a different zakura_native.h`);
  }
  const [first] = receipts;
  for (const [index, receipt] of receipts.entries()) {
    for (const key of ['tree', 'lockSha256', 'abiVersion', 'androidApi']) {
      assert.deepEqual(receipt[key], first[key], `${outputs[index]}: ${key} differs from ${outputs[0]}`);
    }
  }
  // Each platform's artifacts, copied and stripped once into a staging directory, then
  // into every package that ships the platform.
  const outDir = out === undefined ? undefined : resolve(out);
  const packagePath = dir => outDir === undefined ? join(base, dir) : join(outDir, basename(dir));
  const staging = outDir === undefined ? join(base, 'build', `react-native-package-${variant}`)
    : join(outDir, `.react-native-package-${variant}`);
  rmSync(staging, { recursive: true, force: true });
  // `symbols`: each symbol file's receipt entry; `symbolFiles`: where it is.
  const artifacts = {}, stripped = {}, symbols = {}, symbolFiles = {};
  try {
    for (const [platform, index] of Object.entries(sources)) {
      const { output: path } = PLATFORMS[platform];
      cpSync(join(outputs[index], path), join(staging, path), { recursive: true });
      for (const name of Object.keys(receipts[index].artifacts).filter(name => name.startsWith(path)).sort()) {
        if (strip && LIBRARY[platform].test(name)) stripped[platform] = strip(platform, join(staging, name));
        artifacts[name] = sha(readFileSync(join(staging, name)));
      }
      // The symbol files never go in a native package: its receipt records them, for
      // matching a crash report to the files in the symbols package (#291).
      for (const [name, symbol] of Object.entries(receipts[index].symbols ?? {})) {
        if (!name.startsWith(`symbols/${platform}/`)) continue;
        assert.ok(!name.split('/').includes('..'), `${outputs[index]}: invalid symbol file path ${name}`);
        assert.ok(existsSync(join(outputs[index], name)), `${outputs[index]}: missing symbol file ${name}`);
        assert.equal(sha(readFileSync(join(outputs[index], name))), symbol.sha256, `${outputs[index]}: symbol file checksum: ${name}`);
        symbols[name] = symbol;
        symbolFiles[name] = join(outputs[index], name);
      }
    }

    const written = [];
    for (const target of [nativePackage(variant), ...['android', 'ios'].filter(platform => sources[platform] !== undefined)
      .map(platform => nativePackage(variant, platform))]) {
      const pkg = packagePath(target.dir);
      const platforms = target.platforms.filter(platform => sources[platform] !== undefined);
      // Start from no native files: libraries left by an earlier build (or an older library
      // name) must not ship beside the ones this receipt describes.
      for (const generated of [...Object.values(PLATFORMS).map(({ package: dir }) => dir), 'native-build.json', 'licenses']) {
        rmSync(join(pkg, generated), { recursive: true, force: true });
      }
      const source = join(base, NATIVE_PACKAGES[0].dir);
      if (pkg !== source) {
        // Everything but package.json is packages/react-native's, copied as it is now, and
        // package.json is the one committed for the package.
        mkdirSync(pkg, { recursive: true });
        for (const entry of readdirSync(pkg)) if (entry !== 'package.json') rmSync(join(pkg, entry), { recursive: true, force: true });
        if (outDir !== undefined) cpSync(join(base, target.dir, 'package.json'), join(pkg, 'package.json'));
        // A package for one platform takes only what its `files` name: not the other's glue.
        for (const path of packageSources(source, JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).files)) {
          mkdirSync(dirname(join(pkg, path)), { recursive: true });
          cpSync(join(source, path), join(pkg, path));
        }
        // Its README names it, not @zcashlabs/zcash.js-native (#391).
        writeFileSync(join(pkg, 'README.md'), nativeReadme(readFileSync(join(source, 'README.md'), 'utf8'), target));
      }
      for (const platform of platforms) {
        cpSync(join(staging, PLATFORMS[platform].output), join(pkg, PLATFORMS[platform].package), { recursive: true });
      }
      cpSync(join(outputs[0], 'include/zakura_native.h'), join(pkg, 'include/zakura_native.h'));
      // The notices of what the native library contains (#292), not all of the SDK's.
      mkdirSync(join(pkg, 'licenses'), { recursive: true });
      for (const name of NATIVE_NOTICES) cpSync(join(base, 'licenses', name), join(pkg, 'licenses', name));
      writeFileSync(join(pkg, 'licenses/README.md'), NATIVE_NOTICES_README);

      // One receipt per package: the shared identity and variant, its platforms' stripped
      // artifacts and how they were stripped, and each output's own receipt (its tools,
      // such as the NDK or Xcode, its dependency graph and the unstripped hashes) under
      // `builds`.
      const own = name => platforms.some(platform => name.startsWith(PLATFORMS[platform].output));
      const receipt = {
        format: first.format, abiVersion: first.abiVersion, variant, revision, tree: first.tree,
        lockSha256: first.lockSha256, androidApi: first.androidApi, targets: platforms,
        artifacts: Object.fromEntries(Object.entries(artifacts).filter(([name]) => own(name))),
        ...(strip ? { stripped: Object.fromEntries(platforms.filter(platform => stripped[platform])
          .map(platform => [platform, stripped[platform]])) } : {}),
        symbols: Object.fromEntries(Object.entries(symbols)
          .filter(([name]) => platforms.some(platform => name.startsWith(`symbols/${platform}/`)))),
        builds: [...new Set(platforms.map(platform => sources[platform]))].sort().map(index => receipts[index]),
      };
      writeFileSync(join(pkg, 'native-build.json'), `${JSON.stringify(receipt, null, 2)}\n`);
      if (outDir !== undefined) writeFileSync(join(pkg, CHECKOUT_FILE), `${resolve(base)}\n`);
      // The prepack guard, on what was just assembled.
      checkReactNativePackage({ base, variant, platform: target.platform, unstripped: !strip, package: pkg,
        require: target.platform === 'all' ? required : target.platforms });
      written.push({ ...target, receipt, path: pkg });
      const size = Object.keys(receipt.artifacts).reduce((sum, name) => sum + statSync(join(staging, name)).size, 0);
      console.error(`${target.name} ${version}, ${variant} build: ${platforms.join(' + ')}, `
        + `${Object.keys(receipt.artifacts).length} native files (${(size / 1048576).toFixed(1)} MiB`
        + `${strip ? ', stripped' : ', NOT stripped'}) from ${revision}${outDir === undefined ? '' : ` in ${pkg}`}`);
    }

    // The symbols package: every output's symbol files as built, and a receipt that names
    // them and the libraries the native packages ship (#291). Only its package.json is
    // committed; --out copies it beside the native packages.
    const target = symbolsPackage(variant), pkg = packagePath(target.dir);
    mkdirSync(pkg, { recursive: true });
    for (const entry of readdirSync(pkg)) if (entry !== 'package.json') rmSync(join(pkg, entry), { recursive: true, force: true });
    if (outDir !== undefined) cpSync(join(base, target.dir, 'package.json'), join(pkg, 'package.json'));
    for (const [name, path] of Object.entries(symbolFiles)) {
      mkdirSync(dirname(join(pkg, name)), { recursive: true });
      cpSync(path, join(pkg, name));
    }
    cpSync(join(base, NATIVE_PACKAGES[0].dir, 'LICENSE'), join(pkg, 'LICENSE'));
    mkdirSync(join(pkg, 'licenses'), { recursive: true });
    for (const name of NATIVE_NOTICES) cpSync(join(base, 'licenses', name), join(pkg, 'licenses', name));
    writeFileSync(join(pkg, 'licenses/README.md'), NATIVE_NOTICES_README);
    writeFileSync(join(pkg, 'README.md'), symbolsReadme(variant));
    const platforms = Object.keys(sources).sort();
    const receipt = {
      format: first.format, abiVersion: first.abiVersion, variant, revision, tree: first.tree,
      lockSha256: first.lockSha256, androidApi: first.androidApi, targets: platforms,
      symbols, libraries: artifacts, builds: [...new Set(Object.values(sources))].sort().map(index => receipts[index]),
    };
    writeFileSync(join(pkg, 'native-build.json'), `${JSON.stringify(receipt, null, 2)}\n`);
    if (outDir !== undefined) writeFileSync(join(pkg, CHECKOUT_FILE), `${resolve(base)}\n`);
    // Against this run's native packages: one for a platform it did not build is left as
    // it was, and the symbols package's own prepack guard compares it too.
    checkSymbolsPackage({ base, variant, require: required, platforms: written.map(({ platform }) => platform), package: pkg });
    written.push({ ...target, platforms, receipt, path: pkg });
    const size = Object.values(symbolFiles).reduce((sum, path) => sum + statSync(path).size, 0);
    console.error(`${target.name} ${version}, ${variant} build: ${platforms.join(' + ')}, `
      + `${Object.keys(symbols).length} symbol files (${(size / 1048576).toFixed(1)} MiB) from ${revision}`
      + `${outDir === undefined ? '' : ` in ${pkg}`}`);
    return written;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// The path as run, resolved as Node resolves the module's own URL: through symlinks (macOS's /var
// is /private/var), or the script would silently do nothing (#453).
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  // A one-line reason and exit status 1, not a stack trace: the causes are the inputs.
  try {
    const { values: options, positionals } = parseArgs({ allowPositionals: true,
      options: { require: { type: 'string' }, variant: { type: 'string', default: 'wallet' }, 'no-strip': { type: 'boolean' },
        out: { type: 'string' } } });
    if (!positionals.length) {
      throw new Error('usage: node scripts/build-react-native-package.js [--variant voting] [--require android,ios] [--no-strip] '
        + '[--out DIR] MOBILE_BUILD_OUTPUT...');
    }
    buildReactNativePackage({ outputs: positionals, variant: options.variant, strip: options['no-strip'] ? false : systemStrip(),
      require: options.require?.split(',').map(platform => platform.trim()) ?? [], out: options.out });
  } catch (error) {
    console.error(`React Native package not built: ${oneLine(error)}`);
    process.exitCode = 1;
  }
}
