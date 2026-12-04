// The engine's C ABI (crates/native/include/zakura_native.h) as a JavaScript
// transport, over one instance of the module. Shared by the Node and browser hosts.
import { engineError } from './failure.js';

const PENDING = 3;

export function bindAbi(x, memory) {
  if (x.zb_abi_version() !== 1) throw engineError('RUNTIME_UNAVAILABLE', 'voting engine ABI mismatch');
  const u8 = () => new Uint8Array(memory.buffer);
  const encoder = new TextEncoder();
  // ZbBuffer { ptr, len } comes back through an out-pointer and is freed by pointer.
  const result = x.__wbindgen_malloc(8, 4);
  const take = () => {
    const view = new DataView(memory.buffer);
    const ptr = view.getUint32(result, true), len = view.getUint32(result + 4, true);
    const bytes = u8().slice(ptr, ptr + len);
    x.zb_buffer_free(result);
    return bytes;
  };
  const begin = (runtime, name, args) => {
    const nameBytes = encoder.encode(name);
    const n = Math.max(nameBytes.length, 1), a = Math.max(args.length, 1);
    const namePtr = x.__wbindgen_malloc(n, 1), argsPtr = x.__wbindgen_malloc(a, 1);
    u8().set(nameBytes, namePtr);
    u8().set(args, argsPtr);
    try {
      return x.zb_call_start(BigInt(runtime), namePtr, nameBytes.length, argsPtr, args.length);
    } finally {
      // Arguments may carry a hotkey secret, mnemonic or passphrase: clear the engine's
      // copy before its memory is reused (#300).
      u8().fill(0, argsPtr, argsPtr + args.length);
      x.__wbindgen_free(namePtr, n, 1);
      x.__wbindgen_free(argsPtr, a, 1);
    }
  };
  return {
    /** Blocks until the call finishes; runtime 0 runs stateless calls immediately. */
    call(runtime, name, args) {
      x.zb_call_wait(result, begin(runtime, name, args));
      return take();
    },
    /** Resolves when the call finishes, polling without blocking. */
    start(runtime, name, args, stopped = () => undefined) {
      const ticket = begin(runtime, name, args);
      return new Promise((resolve, reject) => {
        const poll = () => {
          // A failed or closed engine never answers: stop polling instead of spinning (#122).
          const reason = stopped();
          if (reason) return reject(reason);
          try {
            x.zb_call_poll(result, ticket);
            const bytes = take();
            if (bytes.length === 1 && bytes[0] === PENDING) setTimeout(poll, 2);
            else resolve(bytes);
          } catch (error) { reject(error); }
        };
        poll();
      });
    },
    createRuntime() {
      const id = x.zb_runtime_create();
      if (id === 0n) throw new Error('RUNTIME_UNAVAILABLE');
      return Number(id);
    },
    destroyRuntime(runtime) { x.zb_runtime_destroy(BigInt(runtime)); },
  };
}

/** Runs the reactor's initialization (see crates/native/src/lib.rs `_initialize`). */
export function initialize(x) {
  if (typeof x._initialize !== 'function') {
    throw engineError('RUNTIME_UNAVAILABLE', 'voting engine module is not a WASI reactor: `wasm` is not the voting engine');
  }
  x._initialize();
}

/**
 * The limits `{ initial, maximum }` (in pages; `maximum` undefined if none) the module's
 * imported memory declares, read from its import section, so the host's shared memory
 * always satisfies them however the engine grows. Undefined when it imports no memory.
 */
export function declaredMemory(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let at = 8; // magic and version
  const u32 = () => {
    let result = 0, shift = 0, byte;
    do { byte = view[at++]; result |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
    return result >>> 0;
  };
  const skipName = () => { const n = u32(); at += n; };
  const limits = () => { const flags = u32(); const initial = u32(); return { initial, maximum: flags & 1 ? u32() : undefined }; };
  while (at < view.length) {
    const id = view[at++], size = u32(), end = at + size;
    if (id !== 2) { at = end; continue; }
    for (let count = u32(); count > 0; count--) {
      skipName(); skipName();
      const kind = view[at++];
      if (kind === 0) u32(); // function: type index
      else if (kind === 1) { at++; limits(); } // table: element type, limits
      else if (kind === 2) return limits(); // memory
      else if (kind === 3) at += 2; // global: value type, mutability
      else if (kind === 4) { at++; u32(); } // tag
      else throw new Error('voting engine: unknown import kind');
    }
    return undefined;
  }
  return undefined;
}

/** Whether `maximumPages` is a memory size the hosts accept, checked before compiling. */
export const validPages = pages => Number.isInteger(pages) && pages >= 1 && pages <= 65536;

/**
 * The engine's shared memory: `initial` pages, growing to `maximumPages` or the module's
 * declared maximum, whichever is lower (an import can promise no more than it declares).
 * The hosts check `maximumPages` with validPages first.
 */
export function sharedMemory(initial, declaredMaximum, maximumPages) {
  const maximum = Math.min(maximumPages, declaredMaximum ?? maximumPages);
  if (initial > maximum) {
    throw engineError('INVALID_ARGUMENT', `createEngine: the engine needs ${initial} memory pages, more than its maximum of ${maximum}`);
  }
  return new WebAssembly.Memory({ initial, maximum, shared: true });
}
