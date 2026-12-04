// expo/fetch passed everywhere the SDK takes a fetch (#331).
import { fetch as expoFetch } from 'expo/fetch';
import { createLightClient, createWalletClient, downloadProvingParameters, grpc, nativeProving } from '@zcashlabs/zcash.js';
import type { FetchLike, TransportOptions } from '@zcashlabs/zcash.js';

export const streaming: FetchLike = expoFetch;
export const transportOptions: Partial<TransportOptions> = { fetch: expoFetch };

export async function setUp(directory: string, key: Uint8Array) {
  await downloadProvingParameters({ directory: `${directory}/zcash-params`, fetch: expoFetch });
  await createLightClient('https://testnet.zec.rocks:443', { network: 'testnet', transportOptions: { fetch: expoFetch } });
  grpc('https://testnet.zec.rocks:443', {
    sourceId: 'zec.rocks', timeoutMs: 30_000, readRetry: { attempts: 2, delayMs: 500 },
    maxResponseBytes: 4 * 1024 * 1024, fetch: expoFetch,
  });
  return createWalletClient('https://testnet.zec.rocks:443', {
    network: 'testnet',
    storage: { kind: 'native-filesystem', path: `${directory}/wallet`, encryptionKey: key },
    proving: nativeProving({ directory: `${directory}/zcash-params` }),
    transportOptions: { fetch: expoFetch },
    pir: { status: { origin: 'https://pir.invalid' }, fetch: expoFetch },
  });
}
