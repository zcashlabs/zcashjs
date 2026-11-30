// WASI preview1 for one engine thread in a browser worker.
//
// Files live in OPFS, whose synchronous access handles are exclusive per file, so one
// file-system worker (browser-fs.js) owns them all. A thread sends each file call to it
// over `port` and blocks on `cell` (Atomics.wait is allowed in workers) until it is
// done; the file-system worker reads and writes the engine's shared memory directly.
// Clocks, randomness and sleeps are answered here.
const PREOPEN = 3;
const E = { BADF: 8, INVAL: 28, IO: 29 };
const FILE_CALLS = [
  'fd_close', 'fd_fdstat_get', 'fd_filestat_get', 'fd_filestat_set_size', 'fd_read', 'fd_seek', 'fd_sync',
  'path_create_directory', 'path_filestat_get', 'path_open', 'path_remove_directory', 'path_rename', 'path_unlink_file',
];
// Path arguments (pointer, length) by call, decoded here so the file worker gets text.
const PATHS = {
  path_create_directory: [[1, 2]], path_filestat_get: [[2, 3]], path_open: [[2, 3]],
  path_remove_directory: [[1, 2]], path_rename: [[1, 2], [4, 5]], path_unlink_file: [[1, 2]],
};

export function wasiImports(memory, port, cell) {
  const state = new Int32Array(cell);
  const u8 = () => new Uint8Array(memory.buffer), view = () => new DataView(memory.buffer);
  const decoder = new TextDecoder();
  // Views of shared memory cannot be decoded or filled by the platform directly: copy.
  const text = (ptr, len) => decoder.decode(u8().slice(ptr, ptr + len));
  const remote = name => (...args) => {
    const paths = (PATHS[name] ?? []).map(([p, l]) => text(args[p], args[l]));
    Atomics.store(state, 0, 0);
    port.postMessage({ name, args, paths });
    Atomics.wait(state, 0, 0);
    return Atomics.load(state, 1);
  };
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const imports = {
    random_get: (ptr, len) => {
      const bytes = new Uint8Array(len);
      for (let at = 0; at < len; at += 65536) crypto.getRandomValues(bytes.subarray(at, Math.min(len, at + 65536)));
      u8().set(bytes, ptr);
      return 0;
    },
    environ_sizes_get: (count, size) => { view().setUint32(count, 0, true); view().setUint32(size, 0, true); return 0; },
    environ_get: () => 0,
    clock_time_get: (id, _precision, out) => {
      const ns = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));
      view().setBigUint64(out, ns, true);
      return 0;
    },
    fd_prestat_get: (fd, ptr) => {
      if (fd !== PREOPEN) return E.BADF;
      view().setUint8(ptr, 0); view().setUint32(ptr + 4, 1, true);
      return 0;
    },
    fd_prestat_dir_name: (fd, ptr) => { if (fd !== PREOPEN) return E.BADF; u8()[ptr] = 0x2f; return 0; },
    fd_fdstat_set_flags: () => 0,
    path_filestat_set_times: () => 0,
    path_readlink: () => E.INVAL,
    fd_write: (fd, ptr, n, out) => {
      if (fd !== 1 && fd !== 2) return remote('fd_write')(fd, ptr, n, out);
      let total = 0, line = '';
      for (let i = 0; i < n; i++) {
        const buffer = view().getUint32(ptr + 8 * i, true), length = view().getUint32(ptr + 8 * i + 4, true);
        line += text(buffer, length);
        total += length;
      }
      (fd === 1 ? console.log : console.error)(line.replace(/\n$/, ''));
      view().setUint32(out, total, true);
      return 0;
    },
    poll_oneoff: (input, out, n, events) => {
      // The engine subscribes to clocks only (sleeps): wait out the longest timeout.
      const v = view();
      let timeout = 0n;
      for (let i = 0; i < n; i++) {
        const at = input + 48 * i;
        if (v.getUint8(at + 8) === 0) { const t = v.getBigUint64(at + 24, true); if (t > timeout) timeout = t; }
      }
      Atomics.wait(sleeper, 0, 0, Number(timeout / 1000000n));
      if (n > 0) { v.setBigUint64(out, v.getBigUint64(input, true), true); v.setUint16(out + 8, 0, true); v.setUint8(out + 10, 0); }
      v.setUint32(events, n > 0 ? 1 : 0, true);
      return 0;
    },
    proc_exit: code => { throw new Error(`voting engine exited (${code})`); },
    sched_yield: () => 0,
  };
  for (const name of FILE_CALLS) imports[name] = remote(name);
  return imports;
}
