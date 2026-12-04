// The Sapling proving parameters for the repository's tests and for
// @zcashlabs/zcash.js-sapling-params: one verified copy in .cache/proving, fetched from
// download.z.cash once and checked against the SDK's pins (length, SHA-256, BLAKE2b-512).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

/** The SDK's pins, read from src/wallet/proving-assets.ts (no build needed). */
export function saplingPins(base = root) {
  const source = readFileSync(join(base, 'src/wallet/proving-assets.ts'), 'utf8');
  const pins = [...source.matchAll(/assetId: '([\w.-]+)',[^}]*?byteLength: (\d+),\s*sha256: '([0-9a-f]{64})',\s*blake2b512: '([0-9a-f]{128})'/g)]
    .map(([, assetId, byteLength, sha256, blake2b512]) => ({ assetId, byteLength: Number(byteLength), sha256, blake2b512 }));
  assert.deepEqual(pins.map(pin => pin.assetId), ['sapling-spend.params', 'sapling-output.params'],
    'src/wallet/proving-assets.ts: Sapling parameter pins');
  return pins;
}

/** Check `file` against `pin`: its length and both digests. */
export function verifySaplingFile(file, pin) {
  const bytes = readFileSync(file);
  assert.equal(bytes.length, pin.byteLength, `proving asset size: ${file}`);
  for (const algorithm of ['sha256', 'blake2b512']) {
    assert.equal(createHash(algorithm).update(bytes).digest('hex'), pin[algorithm], `proving asset ${algorithm}: ${file}`);
  }
  return bytes;
}

/** The verified .cache/proving directory, downloading what is missing. */
export function ensureSaplingParameters(base = root) {
  const proving = join(base, '.cache/proving');
  mkdirSync(proving, { recursive: true });
  for (const pin of saplingPins(base)) {
    const path = join(proving, pin.assetId), partial = `${path}.part`;
    if (!existsSync(path)) {
      try {
        execFileSync('curl', ['--fail', '--location', '--retry', '3', '--output', partial,
          `https://download.z.cash/downloads/${pin.assetId}`], { stdio: ['ignore', 2, 2] });
        verifySaplingFile(partial, pin);
        renameSync(partial, path);
      } finally { rmSync(partial, { force: true }); }
    }
    verifySaplingFile(path, pin);
  }
  return proving;
}
