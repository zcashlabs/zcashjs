// React Native (Hermes) global fallbacks, evaluated before any other SDK module: it
// imports only dependency-free modules, so later modules see the patched globals
// when they capture intrinsics at load time.
//
// Only TextDecoder and TextEncoder are installed globally, and only where the engine has
// none or a nonconforming one: @zcashlabs/zcash.js-voting, which the SDK does not bundle,
// decodes and encodes with the globals (#300), and an app's own code expects them. What
// else Hermes lacks stays local to the SDK (#343): Symbol.asyncIterator and structuredClone
// come from react-native-intrinsics.ts, which the React Native build injects for the global
// names, and the SDK reads abort state without AbortSignal reason or throwIfAborted.
import { FallbackTextDecoder } from './text-decoder.js';

const globals = globalThis as Record<string, unknown>;

type Decoder = { decode(input?: Uint8Array): string };

function decoderUsable(): boolean {
  try {
    const Decoder = globals.TextDecoder as (new (label?: string, options?: object) => Decoder) | undefined;
    if (typeof Decoder !== 'function') return false;
    new Decoder('ascii', { fatal: true });
    // Hermes' early TextDecoder ignored `fatal`; require it to reject invalid UTF-8.
    try {
      new Decoder('utf-8', { fatal: true }).decode(Uint8Array.of(0xff));
      return false;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}
if (!decoderUsable()) globals.TextDecoder = FallbackTextDecoder;

if (typeof globals.TextEncoder !== 'function') {
  globals.TextEncoder = class TextEncoder {
    readonly encoding = 'utf-8';
    encode(input = ''): Uint8Array {
      const out: number[] = [];
      for (const char of String(input)) {
        let code = char.codePointAt(0)!;
        if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd; // Lone surrogate.
        if (code < 0x80) out.push(code);
        else if (code < 0x800) out.push(0xc0 | code >> 6, 0x80 | code & 63);
        else if (code < 0x10000) out.push(0xe0 | code >> 12, 0x80 | code >> 6 & 63, 0x80 | code & 63);
        else out.push(0xf0 | code >> 18, 0x80 | code >> 12 & 63, 0x80 | code >> 6 & 63, 0x80 | code & 63);
      }
      return Uint8Array.from(out);
    }
  };
}
