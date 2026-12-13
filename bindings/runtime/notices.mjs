import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const runtimeNotices = ['CODECS.txt', 'NATIVE.txt', 'PLATFORM.txt', 'RUST-NIGHTLY.html', 'RUST-STABLE.html', 'native-sources.json'];

export function copyRuntimeNotices(bindings, output) {
  const dir = join(output, 'licenses');
  mkdirSync(dir);
  copyFileSync(join(bindings, 'licenses/README.md'), join(dir, 'README.md'));
  for (const name of runtimeNotices) copyFileSync(join(bindings, '../licenses', name), join(dir, name));
}
