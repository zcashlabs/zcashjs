/** One parameter file: where it is, its length and its SHA-256 (lowercase hex). */
export type SaplingParamsFile = {
  readonly url: URL;
  readonly byteLength: number;
  readonly sha256: string;
};

/** The Sapling proving parameters. Pass `packagedProving(saplingParams)` from
 * `@zcashlabs/zcash.js` as a wallet's `proving`. */
export declare const saplingParams: {
  readonly files: {
    readonly 'sapling-spend.params': SaplingParamsFile;
    readonly 'sapling-output.params': SaplingParamsFile;
  };
};
