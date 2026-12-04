// React Native bundles no proving parameters: createWalletClient without `proving` is
// refused up front, naming nativeProving, instead of the first send failing (#330).
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');

test('a React Native wallet without proving is refused before any native work (#330)', () => {
  assert.ok(existsSync(join(root, 'dist/react-native/index.js')), 'run npm run build first');
  const output = execFileSync(process.execPath, ['--import', './web-globals.mjs', 'proving-required-scenario.mjs'], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000,
  });
  const refused = { code: 'INVALID_ARGUMENT', detail: 'PROVING_REQUIRED', namesNativeProving: true };
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), {
    endpoint: refused, options: refused, nativeCalls: 0, configuredReachesNative: true,
  });
});
