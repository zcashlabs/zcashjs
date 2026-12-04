// The platform's global fetch, wherever an app's libs declare one (#331).
import { createLightClient, downloadProvingParameters } from '@zcashlabs/zcash.js';
import type { FetchLike } from '@zcashlabs/zcash.js';

export const global: FetchLike = fetch;
export const bound: FetchLike = globalThis.fetch;
export async function setUp(directory: string) {
  await downloadProvingParameters({ directory, fetch });
  await createLightClient('https://testnet.zec.rocks:443', { transportOptions: { fetch } });
}
