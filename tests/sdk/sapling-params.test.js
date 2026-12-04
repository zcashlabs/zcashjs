// @zcashlabs/zcash.js-sapling-params (#275): assembled from the verified parameters, packed
// with exactly its files, refused with hashes that are not the SDK's pins, loaded offline
// through packagedProving with every load verified, and emitted as assets by bundlers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import webpack from 'webpack';
import { build } from 'vite';
import { packagedProving } from '@zcashlabs/zcash.js';
import { ProvingAssets, provingOptions, saplingAssets } from '../../dist/src/wallet/proving-assets.js';

const root = resolve(import.meta.dirname, '../..');
const pkg = join(root, 'packages/sapling-params');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const code = promise => promise.then(() => 'resolved', error => error.code);
execFileSync(process.execPath, ['scripts/build-sapling-params-package.js'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
const { saplingParams } = await import(pathToFileURL(join(pkg, 'index.js')).href);

async function load(options, packageOwned = false) {
  const assets = new ProvingAssets(provingOptions(options), packageOwned);
  try {
    const result = await assets.sapling();
    return [result.spend, result.output];
  } finally { await assets.close(); }
}

test('the package packs exactly the parameters, their hashes, its code and the notices', t => {
  const [packed] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: pkg, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  assert.deepEqual(packed.files.map(file => file.path).sort(), ['LICENSE', 'README.md', 'SHA256SUMS', 'index.d.ts', 'index.js',
    'licenses/SAPLING-PARAMETERS-APACHE.txt', 'licenses/SAPLING-PARAMETERS-MIT.txt', 'licenses/SAPLING-PARAMETERS.md',
    'package.json', 'sapling-output.params', 'sapling-spend.params']);
  for (const asset of saplingAssets) {
    assert.equal(packed.files.find(file => file.path === asset.assetId).size, asset.byteLength);
    assert.equal(sha(readFileSync(join(pkg, asset.assetId))), asset.sha256);
    assert.deepEqual(saplingParams.files[asset.assetId], { url: new URL(asset.assetId, pathToFileURL(join(pkg, '/'))),
      byteLength: asset.byteLength, sha256: asset.sha256 });
  }
  assert.equal(readFileSync(join(pkg, 'SHA256SUMS'), 'utf8'), saplingAssets.map(asset => `${asset.sha256}  ${asset.assetId}\n`).join(''));
  for (const name of readdirSync(join(pkg, 'licenses'))) {
    assert.ok(readFileSync(join(pkg, 'licenses', name)).equals(readFileSync(join(root, 'licenses', name))), name);
  }
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  const sdk = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.version, sdk.version);
  assert.deepEqual(manifest.peerDependencies, { '@zcashlabs/zcash.js': sdk.version });
  assert.equal(manifest.dependencies, undefined);
  for (const hook of ['preinstall', 'install', 'postinstall']) assert.equal(manifest.scripts[hook], undefined);
  // The SDK itself no longer carries them (#275).
  const [sdkPacked] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  assert.ok(!sdkPacked.files.some(file => file.path.endsWith('.params')), 'the SDK package ships no parameters');
  t.diagnostic(`sapling-params tarball ${packed.size} bytes, unpacked ${packed.unpackedSize}; `
    + `SDK tarball ${sdkPacked.size} bytes, unpacked ${sdkPacked.unpackedSize}`);
});

test('the package build refuses hashes or files that are not the SDK\'s pins', t => {
  const base = mkdtempSync(join(tmpdir(), 'zcash-sapling-params-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const copy = path => cpSync(join(root, path), join(base, path), { recursive: true });
  for (const path of ['package.json', 'src/wallet/proving-assets.ts', 'packages/sapling-params/index.js',
    'packages/sapling-params/SHA256SUMS', 'packages/sapling-params/package.json']) copy(path);
  for (const dir of readdirSync(join(root, 'packages'))) {
    if (dir !== 'sapling-params') copy(`packages/${dir}/package.json`);
  }
  for (const name of ['SAPLING-PARAMETERS.md', 'SAPLING-PARAMETERS-MIT.txt', 'SAPLING-PARAMETERS-APACHE.txt']) copy(`licenses/${name}`);
  mkdirSync(join(base, '.cache/proving'), { recursive: true });
  for (const asset of saplingAssets) symlinkSync(join(root, '.cache/proving', asset.assetId), join(base, '.cache/proving', asset.assetId));
  const run = () => spawnSync(process.execPath, [join(root, 'scripts/build-sapling-params-package.js'), base], { encoding: 'utf8' });
  let result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sha(readFileSync(join(base, 'packages/sapling-params/sapling-spend.params'))), saplingAssets[0].sha256);
  const refused = (path, change, pattern) => {
    const original = readFileSync(join(base, path));
    writeFileSync(join(base, path), change(original.toString('latin1')), 'latin1');
    result = run();
    assert.equal(result.status, 1, path);
    assert.match(result.stderr, /^@zcashlabs\/zcash.js-sapling-params cannot be packed: /);
    assert.match(result.stderr, pattern);
    writeFileSync(join(base, path), original);
  };
  refused('packages/sapling-params/SHA256SUMS', text => text.replace('8e48', '8e49'), /SHA256SUMS/);
  refused('packages/sapling-params/index.js', text => text.replace('2f0e', '2f0f'), /sha256 of sapling-output.params/);
  refused('packages/sapling-params/index.js', text => text.replace('3592860', '3592861'), /byteLength of sapling-output.params/);
  refused('packages/sapling-params/package.json', text => text.replace('"version": "', '"version": "0'), /version must match the SDK/);
  // A damaged cached file is caught before it is copied.
  rmSync(join(base, '.cache/proving', saplingAssets[1].assetId));
  const damaged = Buffer.from(readFileSync(join(root, '.cache/proving', saplingAssets[1].assetId)));
  damaged[100] ^= 1;
  writeFileSync(join(base, '.cache/proving', saplingAssets[1].assetId), damaged);
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /proving asset sha256/);
});

test('packagedProving reads the installed files offline, verified on every load', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw Error('packaged parameters must not fetch'); });
  const options = packagedProving(saplingParams);
  const [spend, output] = await load(options);
  assert.equal(spend.length, saplingAssets[0].byteLength);
  assert.equal(output.length, saplingAssets[1].byteLength);
  assert.equal(sha(output), saplingAssets[1].sha256);
  // The SDK's loader hands over fresh buffers, adopted without a copy; a caller's wrapper
  // around it is copied, so changing what it returned later changes nothing.
  for (const owned of [true, false]) {
    const loaded = [];
    const assets = new ProvingAssets(provingOptions(owned ? options : { ...options, async loadAsset(args) {
      const bytes = await options.loadAsset(args);
      loaded.push(bytes);
      return bytes;
    } }));
    try {
      const result = await assets.sapling();
      if (!owned) {
        assert.notEqual(result.spend.buffer, loaded[0].buffer);
        loaded[0][0] ^= 1;
        await assets.sapling();
      }
      result.spend[0] ^= 1;
      await assert.rejects(assets.sapling(), { code: 'ASSET_INTEGRITY' }, 'the memory cache is checked again');
    } finally { await assets.close(); }
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);

  // A changed or missing installed file fails the proof; the bytes never pass unchecked.
  const copy = mkdtempSync(join(tmpdir(), 'zcash-sapling-installed-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(pkg, copy, { recursive: true });
  const installed = (await import(`${pathToFileURL(join(copy, 'index.js')).href}`)).saplingParams;
  const bytes = readFileSync(join(copy, 'sapling-output.params'));
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(join(copy, 'sapling-output.params'), bytes);
  assert.equal(await code(load(packagedProving(installed))), 'ASSET_INTEGRITY');
  writeFileSync(join(copy, 'sapling-output.params'), bytes.subarray(1));
  assert.equal(await code(load(packagedProving(installed))), 'ASSET_INTEGRITY');
  rmSync(join(copy, 'sapling-output.params'));
  assert.equal(await code(load(packagedProving(installed))), 'ASSET_UNAVAILABLE');

  // A package for other parameters, or anything else, is refused when it is given.
  const files = name => ({ ...saplingParams.files[name] });
  const other = { files: { 'sapling-spend.params': files('sapling-spend.params'),
    'sapling-output.params': { ...files('sapling-output.params'), sha256: '0'.repeat(64) } } };
  assert.throws(() => packagedProving(other), { code: 'ASSET_INTEGRITY' });
  assert.throws(() => packagedProving({ files: { ...other.files, 'sapling-output.params': { ...files('sapling-output.params'), byteLength: 1 } } }),
    { code: 'ASSET_INTEGRITY' });
  for (const value of [undefined, {}, { files: {} }, { files: { ...saplingParams.files, 'sapling-spend.params': { ...files('sapling-spend.params'), url: 'data:,x' } } }]) {
    assert.throws(() => packagedProving(value), { code: 'INVALID_ARGUMENT' });
  }
});

test('browser bundlers emit the parameter files as assets, loaded only when a proof needs them', async t => {
  const consumer = mkdtempSync(join(tmpdir(), 'zcash-sapling-bundle-'));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  mkdirSync(join(consumer, 'node_modules/@zcashlabs'), { recursive: true });
  symlinkSync(pkg, join(consumer, 'node_modules/@zcashlabs/zcash.js-sapling-params'));
  writeFileSync(join(consumer, 'entry.js'), `import { saplingParams } from '@zcashlabs/zcash.js-sapling-params';
export const files = Object.fromEntries(Object.entries(saplingParams.files).map(([name, file]) => [name, { url: file.url.href, sha256: file.sha256 }]));
`);
  const emitted = folder => Object.fromEntries(readdirSync(folder).filter(name => !/\.m?js$/.test(name))
    .map(name => [sha(readFileSync(join(folder, name))), name]));
  const check = (folder, files) => {
    const assets = emitted(folder);
    for (const asset of saplingAssets) {
      const name = assets[asset.sha256];
      assert.ok(name, `${asset.assetId} emitted`);
      assert.equal(new URL(files[asset.assetId].url).pathname.split('/').at(-1), name);
      assert.equal(files[asset.assetId].sha256, asset.sha256);
    }
  };
  const compiler = webpack({ mode: 'production', context: consumer, target: ['web', 'es2022'], entry: './entry.js', devtool: false,
    performance: { hints: false }, optimization: { minimize: false }, experiments: { outputModule: true },
    output: { path: join(consumer, 'webpack'), filename: 'bundle.js', library: { type: 'module' }, publicPath: 'https://app.test/' } });
  let stats;
  try { stats = await new Promise((done, fail) => compiler.run((error, result) => error ? fail(error) : done(result))); }
  finally { await new Promise((done, fail) => compiler.close(error => error ? fail(error) : done())); }
  assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }));
  check(join(consumer, 'webpack'), (await import(pathToFileURL(join(consumer, 'webpack/bundle.js')).href)).files);

  await build({ configFile: false, logLevel: 'silent', root: consumer, base: 'https://app.test/',
    // An application build: library mode inlines every asset (see docs/api/platforms.md).
    build: { outDir: join(consumer, 'vite'), assetsDir: '', minify: false, target: 'es2022', assetsInlineLimit: 0,
      rollupOptions: { input: join(consumer, 'entry.js'), preserveEntrySignatures: 'strict',
        output: { format: 'es', entryFileNames: 'bundle.js' } } } });
  const bundle = readdirSync(join(consumer, 'vite')).find(name => /\.m?js$/.test(name));
  const source = readFileSync(join(consumer, 'vite', bundle), 'utf8');
  assert.doesNotMatch(source, /data:application/, 'parameters are not inlined');
  check(join(consumer, 'vite'), (await import(pathToFileURL(join(consumer, 'vite', bundle)).href)).files);
});
