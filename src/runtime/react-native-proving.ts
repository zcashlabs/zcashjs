// React Native proving parameters: files in an app directory, verified natively.
// downloadProvingParameters also fills a directory on Node (#275).
import type { FetchLike, LocalProvingOptions, Op } from '../types.js';
import { failure, invalidArgument } from '../errors.js';
import { admitSignal } from '../abort.js';
import { registerNativeProving, saplingAssets } from '../wallet/proving-assets.js';
import { nativeTransport, reactNative } from './platform.js';
import { createStatelessBindings } from './native-glue.mjs';
import { downloadParameters, nodeDirectory, parametersBase, type ParameterFiles } from './sapling-parameters.js';

// Each answers on the native file thread, off the JavaScript thread (#281).
type Files = ReturnType<typeof createStatelessBindings> & {
  file_append(path: string, bytes: Uint8Array): Promise<void>;
  file_size(path: string): Promise<number | undefined>;
  file_remove(path: string): Promise<void>;
  file_commit(from: string, to: string): Promise<void>;
};
let files: Files | undefined;
const native = () => files ??= createStatelessBindings(nativeTransport()) as Files;
function nativeFiles(): ParameterFiles {
  const api = native();
  return {
    size: path => api.file_size(path),
    sha256: path => api.file_sha256(path),
    append: (path, bytes) => api.file_append(path, bytes),
    remove: path => api.file_remove(path),
    commit: (from, to) => api.file_commit(from, to),
  };
}

function directoryPath(directory: unknown): string {
  if (typeof directory !== 'string' || !directory.startsWith('/') || directory.length > 4096
    || directory.includes('\0')) throw invalidArgument();
  return directory.replace(/\/+$/, '');
}

/** Proving options for parameter files `sapling-spend.params` and `sapling-output.params`
 * in `directory` (an absolute app path). The native library checks each file's exact
 * length and SHA-256 when a proof needs it; the parameters never enter JavaScript. */
export function nativeProving(options: { directory: string }): LocalProvingOptions {
  const directory = directoryPath(options?.directory);
  return registerNativeProving(Object.freeze({
    kind: 'local' as const,
    assets: saplingAssets.map(({ sha256, blake2b512: _unused, ...asset }) => {
      void _unused;
      return { ...asset, digest: { algorithm: 'sha256' as const, hex: sha256 } };
    }),
    cache: { kind: 'memory' as const, maxBytes: saplingAssets.reduce((sum, asset) => sum + asset.byteLength, 0) },
    maxConcurrentProofs: 1 as const,
    loadAsset(): Promise<Uint8Array> {
      return Promise.reject(failure('ASSET_UNAVAILABLE', 'proving', 'configure',
        'Native proving parameters are read by the native library.'));
    },
  }), directory);
}

/** Download missing or invalid Sapling parameters into `directory`, verifying each
 * (length and SHA-256) before an atomic rename. On React Native the native library writes
 * and checks the files; pass a streaming `fetch` (e.g. expo/fetch): it hands the SDK
 * chunks that go straight to the file. React Native's default fetch cannot stream and
 * buffers each file (~47 MB for the spend parameters) through base64 (FileReader), a
 * decoded copy and arrayBuffer(), well over 100 MB of JS heap at peak. On Node the files
 * are written with node:fs; in browsers this fails with `RUNTIME_UNAVAILABLE`. An
 * interrupted download keeps its `.part` file and resumes from it with an HTTP range
 * request when the server supports one (otherwise it starts over); the whole file is
 * verified. Every failure is a ZcashError: `ASSET_UNAVAILABLE` (`detail` `NETWORK_ERROR`,
 * `HTTP_STATUS` or `FILE_ERROR`), `ASSET_INTEGRITY` or `ABORTED` (#378). */
export async function downloadProvingParameters(
  options: { directory: string; fetch?: FetchLike; baseUrl?: string } & Op,
): Promise<void> {
  const node = reactNative ? undefined : nodeDirectory(options?.directory);
  const directory = node ? node.directory : directoryPath(options?.directory);
  const signal = options.signal;
  admitSignal(signal);
  const fetcher = options.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
  if (typeof fetcher !== 'function') throw invalidArgument();
  const baseUrl = parametersBase(options.baseUrl);
  await downloadParameters(node ? node.files : nativeFiles(), directory,
    { fetch: fetcher, baseUrl, ...(signal ? { signal } : {}) });
}
