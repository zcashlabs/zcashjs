// The Sapling proving parameters, with the SHA-256s @zcashlabs/zcash.js pins. Pass
// `packagedProving(saplingParams)` as a wallet's `proving`: the SDK checks these hashes
// against its own pins, and every file it loads against them again.
// The static `new URL(..., import.meta.url)` lets browser bundlers emit both files as
// assets, which load only when a proof needs them.
export const saplingParams = Object.freeze({
  files: Object.freeze({
    'sapling-spend.params': Object.freeze({
      url: new URL('./sapling-spend.params', import.meta.url),
      byteLength: 47958396,
      sha256: '8e48ffd23abb3a5fd9c5589204f32d9c31285a04b78096ba40a79b75677efc13',
    }),
    'sapling-output.params': Object.freeze({
      url: new URL('./sapling-output.params', import.meta.url),
      byteLength: 3592860,
      sha256: '2f0ebbcbb9bb0bcffe95a397e7eba89c29eb4dde6191c339db88570e3f3fb0e4',
    }),
  }),
});
