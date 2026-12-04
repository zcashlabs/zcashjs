import type { LocalProvingOptions } from '../types.js';
import { downloadedProving } from './sapling-parameters.js';

/** The default when `proving` is omitted: Sapling parameters fetched on first use and
 * checked against the pinned SHA-256s (#275). The SDK package no longer ships them. */
export function packageProving(): LocalProvingOptions {
  return downloadedProving();
}
