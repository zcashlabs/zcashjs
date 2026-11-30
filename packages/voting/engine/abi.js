// The engine's C ABI (crates/native/include/zakura_native.h) as a JavaScript
// transport, over one instance of the module. Shared by the Node and browser hosts.
const PENDING = 3;

export function bindAbi(x, memory) {
  if (x.zb_abi_version() !== 1) throw new Error('voting engine ABI mismatch');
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
    start(runtime, name, args) {
      const ticket = begin(runtime, name, args);
      return new Promise((resolve, reject) => {
        const poll = () => {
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
  if (typeof x._initialize !== 'function') throw new Error('voting engine module is not a WASI reactor');
  x._initialize();
}
