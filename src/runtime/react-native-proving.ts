// React Native proving parameters: files in an app directory, verified natively.
import type { FetchLike, FetchLikeResponse, LocalProvingOptions, Op } from '../types.js';
import { failure, invalidArgument, isZcashError } from '../errors.js';
import { admitSignal, signalAborted } from '../abort.js';
import { registerNativeProving, saplingAssets } from '../wallet/proving-assets.js';
import { nativeTransport } from './platform.js';
import { createStatelessBindings } from './native-glue.mjs';

// Each answers on the native file thread, off the JavaScript thread (#281).
type Files = ReturnType<typeof createStatelessBindings> & {
  file_append(path: string, bytes: Uint8Array): Promise<void>;
  file_size(path: string): Promise<number | undefined>;
  file_remove(path: string): Promise<void>;
  file_commit(from: string, to: string): Promise<void>;
};
let files: Files | undefined;
const native = () => files ??= createStatelessBindings(nativeTransport()) as Files;

// An abort raises the SDK's ABORTED, not the platform's AbortError or fetch rejection (#303).
const aborted = () => failure('ABORTED', 'proving', 'none', 'Proving parameter download aborted.');
const abortedOr = (error: unknown, signal?: AbortSignal) =>
  signal !== undefined && signalAborted.call(signal) ? aborted() : error;
function checkpoint(signal?: AbortSignal) {
  if (signal !== undefined && signalAborted.call(signal)) throw aborted();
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

/** Download missing or invalid Sapling parameters into `directory`, verifying each
 * natively before an atomic rename. Pass a streaming `fetch` (e.g. expo/fetch): it hands
 * the SDK chunks that go straight to the file. React Native's default fetch cannot stream
 * and buffers each file (~47 MB for the spend parameters) through base64 (FileReader),
 * a decoded copy and arrayBuffer(), well over 100 MB of JS heap at peak. An interrupted
 * download keeps its `.part` file and resumes from it with an HTTP range request when
 * the server supports one (otherwise it starts over); the whole file is verified. */
export async function downloadProvingParameters(
  options: { directory: string; fetch?: FetchLike; baseUrl?: string } & Op,
): Promise<void> {
  const directory = directoryPath(options?.directory);
  const signal = options.signal;
  admitSignal(signal);
  const fetcher = options.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
  if (typeof fetcher !== 'function') throw invalidArgument();
  const base = options.baseUrl ?? 'https://download.z.cash/downloads/';
  if (!/^https:\/\/[^\s?#]+\/$/.test(base)) throw invalidArgument();
  const api = native();
  const integrity = (message: string) => failure('ASSET_INTEGRITY', 'proving', 'configure', message);
  for (const asset of saplingAssets) {
    checkpoint(signal);
    const target = `${directory}/${asset.assetId}`;
    const partial = `${target}.part`;
    if (await api.file_size(target) === asset.byteLength && await api.file_sha256(target) === asset.sha256) continue;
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
      await api.file_append(partial, chunk);
    };
    try {
      // Resume an interrupted download (#285); anything that is not a strict prefix goes.
      let offset = await api.file_size(partial) ?? 0;
      if (offset >= asset.byteLength) {
        await api.file_remove(partial);
        offset = 0;
      }
      const unavailable = () => failure('ASSET_UNAVAILABLE', 'proving', 'configure',
        'Proving parameter download failed.');
      let response = await get(offset);
      if (offset && !resumes(response, offset, asset.byteLength)) {
        if (!response.ok && response.status !== 416) throw unavailable();
        // The server ignored or refused the range: start over, from this body if it is whole.
        await api.file_remove(partial);
        offset = 0;
        if (response.status !== 200) {
          discard(response);
          response = await get(0);
        }
      }
      if (!response.ok) throw unavailable();
      written = offset;
      const body = response.body as ReadableStream<Uint8Array> | null | undefined;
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
      if (written !== asset.byteLength || await api.file_sha256(partial) !== asset.sha256) {
        throw integrity('Proving parameter integrity check failed.');
      }
      await api.file_commit(partial, target);
    } catch (error) {
      // Bytes that failed verification never stay; an interrupted transfer stays to resume.
      if (isZcashError(error) && error.code === 'ASSET_INTEGRITY') {
        try {
          await api.file_remove(partial);
        } catch { /* Report the download failure. */ }
      }
      throw abortedOr(error, signal);
    }
  }
}
