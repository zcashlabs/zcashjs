// Sapling parameters fetched on first use (#275): one verified, resumable download for
// React Native and Node, and the opt-in @zcashlabs/zcash.js-sapling-params package.
import type { FetchLike, FetchLikeBody, FetchLikeResponse, LocalProvingOptions } from '../types.js';
import { failure, invalidArgument, isZcashError } from '../errors.js';
import { signalAborted } from '../abort.js';
import { registerOwnedProving, saplingAssets } from '../wallet/proving-assets.js';
import { platformName } from './platform.js';

/** Where omitted `baseUrl`s download from. */
export const PARAMETERS_URL = 'https://download.z.cash/downloads/';

// An abort raises the SDK's ABORTED, not the platform's AbortError or fetch rejection (#303).
const aborted = () => failure('ABORTED', 'proving', 'none', 'Proving parameter download aborted.');
const abortedOr = (error: unknown, signal?: AbortSignal) =>
  signal !== undefined && signalAborted.call(signal) ? aborted() : error;
function checkpoint(signal?: AbortSignal) {
  if (signal !== undefined && signalAborted.call(signal)) throw aborted();
}
const unavailable = (message: string) => failure('ASSET_UNAVAILABLE', 'proving', 'configure', message);
const integrity = (message: string, detail: 'SIZE_MISMATCH' | 'DIGEST_MISMATCH' = 'SIZE_MISMATCH') =>
  failure('ASSET_INTEGRITY', 'proving', 'configure', message, false, undefined, undefined, undefined, detail);
// Every download failure is a ZcashError (#378). Foreign errors are dropped, not kept as
// `cause`: SDK errors carry fixed text only, and `detail` says which step failed.
/** No connection, or the transfer broke: transient, so retry when online. */
const network = () => failure('ASSET_UNAVAILABLE', 'proving', 'none',
  'Proving parameter download failed: network error.', true, undefined, undefined, undefined, 'NETWORK_ERROR');
/** An HTTP error: a server or rate-limit status is transient; any other names the wrong host or files. */
function httpFailure(status: number) {
  const transient = status === 408 || status === 425 || status === 429 || status >= 500;
  return failure('ASSET_UNAVAILABLE', 'proving', transient ? 'none' : 'configure',
    'Proving parameter download failed: HTTP error.', transient, undefined, undefined, undefined, 'HTTP_STATUS');
}
/** The parameter directory could not be read or written (permissions, no space). */
const fileFailure = () => failure('ASSET_UNAVAILABLE', 'proving', 'configure',
  'Proving parameter files could not be written.', false, undefined, undefined, undefined, 'FILE_ERROR');
/** Download failures as ZcashErrors: the SDK's own pass, anything else is the transfer's. */
const downloadFailure = (error: unknown) => isZcashError(error) ? error : network();

/** An `https:` directory URL, or `http:` on a loopback host (a local copy). */
export function parametersBase(value: unknown): string {
  if (value === undefined) return PARAMETERS_URL;
  if (typeof value !== 'string' || !/^https?:\/\/[^\s?#]+\/$/.test(value)) throw invalidArgument();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidArgument();
  }
  if (url.username || url.password || (url.protocol === 'http:'
    && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw invalidArgument();
  return value;
}

/** The files a download writes: the native file thread on React Native, node:fs on Node. */
export interface ParameterFiles {
  size(path: string): Promise<number | undefined>;
  sha256(path: string): Promise<string>;
  append(path: string, bytes: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  commit(from: string, to: string): Promise<void>;
}

/** `files` with each failure a ZcashError (`FILE_ERROR`): node:fs errors, native tags. */
function guarded(files: ParameterFiles): ParameterFiles {
  const run = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      throw isZcashError(error) ? error : fileFailure();
    }
  };
  return {
    size: path => run(() => files.size(path)),
    sha256: path => run(() => files.sha256(path)),
    append: (path, bytes) => run(() => files.append(path, bytes)),
    remove: path => run(() => files.remove(path)),
    commit: (from, to) => run(() => files.commit(from, to)),
  };
}

/** The `Content-Range` of a response resuming `asset` at `offset`: exactly the rest of it. */
function resumes(response: FetchLikeResponse, offset: number, length: number): boolean {
  if (response.status !== 206) return false;
  const range = (response.headers as FetchLikeResponse['headers'] | undefined)?.get?.('content-range');
  const match = typeof range === 'string' ? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range.trim()) : null;
  return match !== null && Number(match[1]) === offset && Number(match[2]) === length - 1
    && Number(match[3]) === length;
}

function discard(response: FetchLikeResponse) {
  try {
    void response.body?.cancel?.().catch(() => { });
  } catch { /* Nothing to release. */ }
}

// One download per file and directory at a time in this process: two at once would
// interleave their appends to one `.part` file (#350). The second then finds the
// committed file valid and downloads nothing.
const downloads = new Map<string, Promise<unknown>>();
async function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = downloads.get(key) ?? Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.catch(() => { });
  downloads.set(key, tail);
  try {
    return await result;
  } finally {
    if (downloads.get(key) === tail) downloads.delete(key);
  }
}

/** Download missing or invalid Sapling parameters (`only` one of them, if given) into
 * `directory`, verifying each before an atomic rename. An interrupted download keeps its
 * `.part` file and resumes from it with an HTTP range request when the server supports
 * one (otherwise it starts over); the whole file is verified. Concurrent downloads of a
 * file into one directory run one after the other. */
export async function downloadParameters(
  files: ParameterFiles,
  directory: string,
  options: { fetch: FetchLike; baseUrl: string; signal?: AbortSignal },
  only?: string,
): Promise<void> {
  const { fetch: fetcher, baseUrl: base, signal } = options;
  const store = guarded(files);
  for (const asset of saplingAssets) {
    if (only !== undefined && asset.assetId !== only) continue;
    checkpoint(signal);
    const target = `${directory}/${asset.assetId}`;
    await serialized(target, async () => {
      checkpoint(signal);
      const partial = `${target}.part`;
      if (await store.size(target) === asset.byteLength && await store.sha256(target) === asset.sha256) return;
      const get = (offset: number) => fetcher(base + asset.assetId, {
        credentials: 'omit',
        redirect: 'follow',
        ...(offset ? { headers: { range: `bytes=${offset}-` } } : {}),
        ...(signal ? { signal } : {}),
      });
      let written = 0;
      const write = async (chunk: Uint8Array) => {
        written += chunk.length;
        if (written > asset.byteLength) throw integrity('Proving parameter size mismatch.');
        await store.append(partial, chunk);
      };
      try {
        // Resume an interrupted download (#285); anything that is not a strict prefix goes.
        let offset = await store.size(partial) ?? 0;
        if (offset >= asset.byteLength) {
          await store.remove(partial);
          offset = 0;
        }
        let response = await get(offset);
        const failed = () => httpFailure(response.status);
        if (offset && !resumes(response, offset, asset.byteLength)) {
          if (!response.ok && response.status !== 416) throw failed();
          // The server ignored or refused the range: start over, from this body if it is whole.
          await store.remove(partial);
          offset = 0;
          if (response.status !== 200) {
            discard(response);
            response = await get(0);
          }
        }
        if (!response.ok) throw failed();
        written = offset;
        const body: FetchLikeBody | null | undefined = response.body;
        if (body && typeof body.getReader === 'function') {
          const reader = body.getReader();
          try {
            for (;;) {
              checkpoint(signal);
              const { done, value } = await reader.read();
              if (done) break;
              await write(value);
            }
          } finally {
            void reader.cancel().catch(() => { });
          }
        } else {
          const bytes = new Uint8Array(await response.arrayBuffer());
          for (let at = 0; at < bytes.length; at += 1 << 20) await write(bytes.subarray(at, at + (1 << 20)));
        }
        if (written !== asset.byteLength || await store.sha256(partial) !== asset.sha256) {
          throw integrity('Proving parameter integrity check failed.',
            written === asset.byteLength ? 'DIGEST_MISMATCH' : 'SIZE_MISMATCH');
        }
        await store.commit(partial, target);
      } catch (error) {
        // Bytes that failed verification never stay; an interrupted transfer stays to resume.
        if (isZcashError(error) && error.code === 'ASSET_INTEGRITY') {
          try {
            await store.remove(partial);
          } catch { /* Report the download failure. */ }
        }
        throw abortedOr(downloadFailure(error), signal);
      }
    });
  }
}

type Node = {
  fs: typeof import('node:fs/promises');
  stream: typeof import('node:fs');
  path: typeof import('node:path');
  os: typeof import('node:os');
  crypto: typeof import('node:crypto');
  url: typeof import('node:url');
};
function node(): Node | undefined {
  const get = (globalThis as { process?: { getBuiltinModule?(name: string): unknown } }).process?.getBuiltinModule;
  if (platformName !== 'node' || typeof get !== 'function') return undefined;
  return {
    fs: get('node:fs/promises'),
    stream: get('node:fs'),
    path: get('node:path'),
    os: get('node:os'),
    crypto: get('node:crypto'),
    url: get('node:url'),
  } as Node;
}

/** node:fs for `downloadParameters`: owner-only files in an owner-only directory. */
function nodeFiles(n: Node): ParameterFiles {
  return {
    async size(path) {
      try {
        const stat = await n.fs.stat(path);
        return stat.isFile() ? stat.size : undefined;
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async sha256(path) {
      const hash = n.crypto.createHash('sha256');
      for await (const chunk of n.stream.createReadStream(path)) hash.update(chunk as Uint8Array);
      return hash.digest('hex');
    },
    async append(path, bytes) {
      await n.fs.mkdir(n.path.dirname(path), { recursive: true, mode: 0o700 });
      await n.fs.appendFile(path, bytes, { mode: 0o600 });
    },
    remove: path => n.fs.rm(path, { force: true }),
    commit: (from, to) => n.fs.rename(from, to),
  };
}

/** On Node, `directory` (absolute) resolved, with node:fs to download into it. */
export function nodeDirectory(directory: unknown): { directory: string; files: ParameterFiles } | undefined {
  const n = node();
  if (!n) return undefined;
  if (typeof directory !== 'string' || directory.includes('\0') || directory.length > 4096
    || !n.path.isAbsolute(directory)) throw invalidArgument();
  return { directory: n.path.resolve(directory), files: nodeFiles(n) };
}

/** The Node cache directory: `$XDG_CACHE_HOME/zcash.js/sapling-params`, or
 * `~/.cache/zcash.js/sapling-params` when XDG_CACHE_HOME is unset or relative. */
function defaultParametersDirectory(n: Node): string {
  const xdg = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.XDG_CACHE_HOME;
  return n.path.join(xdg && n.path.isAbsolute(xdg) ? xdg : n.path.join(n.os.homedir(), '.cache'),
    'zcash.js', 'sapling-params');
}

/** Exactly `byteLength` bytes of `path`, into a fresh buffer nobody else holds. */
async function readExact(n: Node, path: string, byteLength: number, signal?: AbortSignal): Promise<Uint8Array> {
  const file = await n.fs.open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== byteLength) throw integrity('Proving parameter size mismatch.');
    const bytes = new Uint8Array(byteLength);
    for (let offset = 0; offset < byteLength;) {
      checkpoint(signal);
      const { bytesRead } = await file.read(bytes, offset, Math.min(byteLength - offset, 1 << 24), offset);
      if (!bytesRead) throw integrity('Proving parameter size mismatch.');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

/** Exactly `byteLength` bytes of a response body, into a fresh buffer nobody else holds. */
async function readResponse(
  response: FetchLikeResponse, byteLength: number, signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!response.ok) {
    discard(response);
    throw httpFailure(response.status);
  }
  if (!response.body) throw unavailable('Proving parameter download failed.');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(byteLength);
  let size = 0;
  try {
    for (;;) {
      checkpoint(signal);
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.length > byteLength - size) throw integrity('Proving parameter size mismatch.');
      bytes.set(chunk.value, size);
      size += chunk.value.length;
    }
    if (size !== byteLength) throw integrity('Proving parameter size mismatch.');
    return bytes;
  } finally {
    void reader.cancel().catch(() => { });
    reader.releaseLock();
  }
}

function provingFor(loadAsset: LocalProvingOptions['loadAsset']): LocalProvingOptions {
  return registerOwnedProving(Object.freeze({
    kind: 'local' as const,
    assets: Object.freeze(saplingAssets.map(({ sha256, blake2b512: _unused, ...asset }) => {
      void _unused;
      return Object.freeze({ ...asset, digest: Object.freeze({ algorithm: 'sha256' as const, hex: sha256 }) });
    })),
    cache: Object.freeze({
      kind: 'memory' as const,
      maxBytes: saplingAssets.reduce((sum, asset) => sum + asset.byteLength, 0),
    }),
    maxConcurrentProofs: 1 as const,
    loadAsset,
  }));
}

/**
 * Sapling parameters fetched on first use and checked against the SDK's pinned SHA-256s
 * (the default when `proving` is omitted, with no options).
 *
 * - Node: downloaded once into `directory` (default `$XDG_CACHE_HOME/zcash.js/sapling-params`,
 *   else `~/.cache/zcash.js/sapling-params`), resuming an interrupted download, then read
 *   from there; valid files already there are used without any request.
 * - Browsers: fetched into memory for each wallet. `directory` is refused. The server must
 *   allow cross-origin reads, so a browser app usually serves the two files itself.
 * - React Native: use `nativeProving` with `downloadProvingParameters` instead; a proof
 *   with these options fails with `ASSET_UNAVAILABLE`.
 */
export function downloadedProving(
  options: { directory?: string; baseUrl?: string; fetch?: FetchLike } = {},
): LocalProvingOptions {
  if (!options || typeof options !== 'object') throw invalidArgument();
  const { directory, fetch: given } = options;
  const baseUrl = parametersBase(options.baseUrl);
  if (given !== undefined && typeof given !== 'function') throw invalidArgument();
  const n = node();
  if (directory !== undefined && (typeof directory !== 'string' || directory.includes('\0') || directory.length > 4096
    || !n?.path.isAbsolute(directory))) throw invalidArgument();
  const fetcher = () => {
    const value = given ?? (globalThis as { fetch?: FetchLike }).fetch;
    if (typeof value !== 'function') throw unavailable('No fetch to download proving parameters with.');
    return value;
  };
  return provingFor(async ({ requirement, signal }) => {
    const asset = saplingAssets.find(item => item.assetId === requirement.assetId);
    if (!asset) throw unavailable('Unknown proving asset.');
    if (platformName === 'react-native') {
      throw unavailable(
        'On React Native, pass proving: nativeProving({ directory }) and download with downloadProvingParameters.');
    }
    try {
      if (!n) {
        const response = await fetcher()(baseUrl + asset.assetId, {
          credentials: 'omit', redirect: 'follow', referrerPolicy: 'no-referrer', ...(signal ? { signal } : {}),
        });
        return await readResponse(response, asset.byteLength, signal);
      }
      const folder = n.path.resolve(directory ?? defaultParametersDirectory(n));
      const target = n.path.join(folder, asset.assetId);
      await downloadParameters(nodeFiles(n), folder,
        { fetch: fetcher(), baseUrl, ...(signal ? { signal } : {}) }, asset.assetId);
      return await readExact(n, target, asset.byteLength, signal);
    } catch (error) {
      // A browser fetch that rejects or breaks mid-body is a network failure (#378).
      throw abortedOr(n ? error : downloadFailure(error), signal);
    }
  });
}

/** What `@zcashlabs/zcash.js-sapling-params` exports as `saplingParams`. */
export interface SaplingParams {
  readonly files: Readonly<Record<string, {
    readonly url: URL | string;
    readonly sha256: string;
    readonly byteLength: number;
  }>>;
}

/**
 * Sapling parameters from `@zcashlabs/zcash.js-sapling-params`, with no network access
 * on Node (the installed files) and none beyond the app's own assets in browsers (the
 * files the bundler emits). The package's hashes must be the SDK's pins
 * (`ASSET_INTEGRITY` otherwise), and every load is checked against them again.
 */
export function packagedProving(parameters: SaplingParams): LocalProvingOptions {
  const files = (parameters as { files?: unknown } | null | undefined)?.files;
  if (!files || typeof files !== 'object') throw invalidArgument();
  const urls = new Map<string, URL>();
  for (const asset of saplingAssets) {
    const entry = (files as Record<string, unknown>)[asset.assetId] as
      { url?: unknown; sha256?: unknown; byteLength?: unknown } | undefined;
    if (!entry || typeof entry !== 'object') throw invalidArgument();
    if (entry.sha256 !== asset.sha256 || entry.byteLength !== asset.byteLength) {
      throw integrity('The Sapling parameter package does not match this SDK.');
    }
    let url: URL;
    try {
      url = new URL(String(entry.url));
    } catch {
      throw invalidArgument();
    }
    if (!['file:', 'http:', 'https:'].includes(url.protocol)) throw invalidArgument();
    urls.set(asset.assetId, url);
  }
  return provingFor(async ({ requirement, signal }) => {
    const asset = saplingAssets.find(item => item.assetId === requirement.assetId);
    const url = urls.get(requirement.assetId);
    if (!asset || !url) throw unavailable('Unknown proving asset.');
    try {
      if (url.protocol === 'file:') {
        const n = node();
        if (!n) throw unavailable('Packaged proving parameters need a filesystem.');
        return await readExact(n, n.url.fileURLToPath(url), asset.byteLength, signal);
      }
      const response = await fetch(url.href, {
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', ...(signal ? { signal } : {}),
      });
      return await readResponse(response, asset.byteLength, signal);
    } catch (error) {
      if (!isZcashError(error) && (error as { code?: unknown })?.code === 'ENOENT') {
        throw unavailable('Packaged proving parameter missing.');
      }
      throw abortedOr(url.protocol === 'file:' ? error : downloadFailure(error), signal);
    }
  });
}
