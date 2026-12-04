// undici's own fetch (#331).
import { fetch as undiciFetch } from 'undici-types';
import { downloadProvingParameters } from '@zcashlabs/zcash.js';
import type { FetchLike } from '@zcashlabs/zcash.js';

export const undici: FetchLike = undiciFetch;
export const download = (directory: string) => downloadProvingParameters({ directory, fetch: undiciFetch });
