// The type stays a fetch: a function of another shape is refused (#331).
import { downloadProvingParameters } from '@zcashlabs/zcash.js';
import type { FetchLike } from '@zcashlabs/zcash.js';

// @ts-expect-error The URL is passed as a string.
export const numeric: FetchLike = async (url: number) => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0), url: String(url) });
// @ts-expect-error The response must have status, headers and arrayBuffer().
export const text: FetchLike = async () => 'body';
// @ts-expect-error Response headers need get, has and forEach.
export const headerless: FetchLike = async () => ({ ok: true, status: 200, headers: {}, arrayBuffer: async () => new ArrayBuffer(0) });
// @ts-expect-error The SDK passes a signal, which an init without one cannot take.
export const strict: FetchLike = async (url: string, init: { signal: number }) => { void url; void init; return text(url, {}); };
// @ts-expect-error Not a function.
export const download = () => downloadProvingParameters({ directory: '/params', fetch: 'https://params.invalid/' });
