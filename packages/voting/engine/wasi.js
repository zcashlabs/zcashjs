// WASI preview1 over node:fs for the voting engine (wasm32-wasip1-threads), and each engine
// thread's instance over it.
//
// The engine sees one directory, `root`, as `/`. Every thread of the engine has its
// own instance of these imports; what they must agree on lives in shared memory:
// file positions (by OS fd; engine fds are OS fds + FD_OFFSET) and the owner locks
// the engine takes on `owner.lock` (by inode: one owner per wallet directory).
import fs from 'node:fs';
import path from 'node:path';
import { randomFillSync } from 'node:crypto';

const FD_OFFSET = 1024, PREOPEN = 3, FDS = 65536, LOCKS = 256;
const E = {
  ACCES: 2, BADF: 8, BUSY: 10, EXIST: 20, INVAL: 28, IO: 29, ISDIR: 31, LOOP: 32, NOENT: 44, NOSYS: 52,
  NOTDIR: 54, NOTEMPTY: 55, NOTCAPABLE: 76, PERM: 63, NOSPC: 51,
};
const CODES = {
  ENOENT: E.NOENT, EEXIST: E.EXIST, EISDIR: E.ISDIR, ENOTDIR: E.NOTDIR, ENOTEMPTY: E.NOTEMPTY, EBADF: E.BADF,
  EINVAL: E.INVAL, EACCES: E.ACCES, EPERM: E.PERM, EBUSY: E.BUSY, ELOOP: E.LOOP, ENOSPC: E.NOSPC,
};
const errno = error => CODES[error?.code] ?? E.IO;

/** Shared state for every thread of one engine. */
export function createShared() {
  return { positions: new SharedArrayBuffer(8 * FDS), locks: new SharedArrayBuffer(8 * LOCKS), lockSlot: new SharedArrayBuffer(4 * FDS),
    // 1 for each OS fd the engine opened: only those are reachable as engine fds (#100).
    owned: new SharedArrayBuffer(FDS) };
}

export function wasiImports(memory, root, shared) {
  const positions = new BigInt64Array(shared.positions), locks = new BigInt64Array(shared.locks), lockSlot = new Int32Array(shared.lockSlot);
  const owned = new Uint8Array(shared.owned);
  const realRoot = fs.realpathSync(root);
  const u8 = () => new Uint8Array(memory.buffer), view = () => new DataView(memory.buffer);
  const text = (ptr, len) => Buffer.from(u8().slice(ptr, ptr + len)).toString('utf8');
  // An engine fd is an OS fd the engine opened itself; any other fd of the process (the
  // app's files and sockets) is out of reach, and a closed one is EBADF until reopened.
  const os = fd => {
    const f = fd - FD_OFFSET;
    if (f < 0 || f >= FDS || Atomics.load(owned, f) !== 1) throw Object.assign(new Error('bad fd'), { code: 'EBADF' });
    return f;
  };
  // Engine paths resolve inside root; a path through a symlink leading out is refused.
  const resolve = (dirfd, ptr, len) => {
    if (dirfd !== PREOPEN) return null;
    const full = path.resolve(realRoot, `.${path.sep}${text(ptr, len)}`);
    if (full !== realRoot && !full.startsWith(realRoot + path.sep)) return null;
    let existing = full;
    while (!fs.existsSync(existing)) existing = path.dirname(existing);
    const real = fs.realpathSync(existing);
    return real === realRoot || real.startsWith(realRoot + path.sep) ? full : null;
  };
  const guarded = f => (...args) => { try { return f(...args); } catch (error) { return errno(error); } };
  const inside = f => guarded((dirfd, ptr, len, ...rest) => {
    const full = resolve(dirfd, ptr, len);
    return full === null ? E.NOTCAPABLE : f(full, ...rest);
  });
  const filestat = (ptr, st) => {
    const v = view();
    v.setBigUint64(ptr, BigInt(st.dev), true); v.setBigUint64(ptr + 8, BigInt(st.ino), true);
    v.setUint8(ptr + 16, st.isDirectory() ? 3 : st.isSymbolicLink() ? 7 : 4);
    v.setBigUint64(ptr + 24, BigInt(st.nlink), true); v.setBigUint64(ptr + 32, BigInt(st.size), true);
    for (const [at, ms] of [[40, st.atimeMs], [48, st.mtimeMs], [56, st.ctimeMs]]) v.setBigUint64(ptr + at, BigInt(Math.round(ms * 1e6)), true);
  };
  const iovs = (ptr, n) => Array.from({ length: n }, (_, i) => [view().getUint32(ptr + 8 * i, true), view().getUint32(ptr + 8 * i + 4, true)]);
  const claim = (f, inode) => {
    const key = BigInt(inode) + 1n;
    for (let i = 0; i < LOCKS; i++) if (Atomics.load(locks, i) === key) return false;
    for (let i = 0; i < LOCKS; i++) {
      if (Atomics.compareExchange(locks, i, 0n, key) !== 0n) continue;
      for (let j = 0; j < LOCKS; j++) {
        if (j !== i && Atomics.load(locks, j) === key) { Atomics.store(locks, i, 0n); return false; }
      }
      lockSlot[f] = i + 1;
      return true;
    }
    return false;
  };
  const release = f => {
    const slot = lockSlot[f];
    if (slot) { Atomics.store(locks, slot - 1, 0n); lockSlot[f] = 0; }
  };
  const sleeper = new Int32Array(new SharedArrayBuffer(4));

  return {
    random_get: (ptr, len) => { randomFillSync(u8().subarray(ptr, ptr + len)); return 0; },
    environ_sizes_get: (count, size) => { view().setUint32(count, 0, true); view().setUint32(size, 0, true); return 0; },
    environ_get: () => 0,
    clock_time_get: (id, _precision, out) => {
      view().setBigUint64(out, id === 0 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint(), true);
      return 0;
    },
    fd_prestat_get: (fd, ptr) => {
      if (fd !== PREOPEN) return E.BADF;
      view().setUint8(ptr, 0); view().setUint32(ptr + 4, 1, true);
      return 0;
    },
    fd_prestat_dir_name: (fd, ptr) => { if (fd !== PREOPEN) return E.BADF; u8()[ptr] = 0x2f; return 0; },
    fd_fdstat_get: guarded((fd, ptr) => {
      const type = fd <= 2 ? 2 : fd === PREOPEN || fs.fstatSync(os(fd)).isDirectory() ? 3 : 4;
      const v = view();
      v.setUint8(ptr, type); v.setUint16(ptr + 2, 0, true);
      v.setBigUint64(ptr + 8, 0xffffffffn, true); v.setBigUint64(ptr + 16, 0xffffffffn, true);
      return 0;
    }),
    fd_fdstat_set_flags: () => 0,
    fd_filestat_get: guarded((fd, ptr) => { filestat(ptr, fd === PREOPEN ? fs.statSync(realRoot) : fs.fstatSync(os(fd))); return 0; }),
    fd_filestat_set_size: guarded((fd, size) => { fs.ftruncateSync(os(fd), Number(size)); return 0; }),
    fd_close: guarded(fd => {
      if (fd <= PREOPEN) return 0;
      const f = os(fd);
      if (Atomics.compareExchange(owned, f, 1, 0) !== 1) return E.BADF;
      release(f);
      fs.closeSync(f);
      return 0;
    }),
    fd_sync: guarded(fd => { fs.fsyncSync(os(fd)); return 0; }),
    fd_seek: guarded((fd, offset, whence, out) => {
      const f = os(fd);
      const next = whence === 0 ? offset : whence === 1 ? positions[f] + offset : BigInt(fs.fstatSync(f).size) + offset;
      if (next < 0n) return E.INVAL;
      positions[f] = next;
      view().setBigUint64(out, next, true);
      return 0;
    }),
    fd_read: guarded((fd, ptr, n, out) => {
      let total = 0;
      if (fd > 2) {
        const f = os(fd);
        let at = positions[f];
        for (const [buffer, length] of iovs(ptr, n)) {
          const got = fs.readSync(f, u8(), buffer, length, Number(at));
          total += got; at += BigInt(got);
          if (got < length) break;
        }
        positions[f] = at;
      }
      view().setUint32(out, total, true);
      return 0;
    }),
    fd_write: guarded((fd, ptr, n, out) => {
      let total = 0;
      if (fd === 1 || fd === 2) {
        for (const [buffer, length] of iovs(ptr, n)) total += fs.writeSync(fd, u8(), buffer, length);
      } else {
        const f = os(fd);
        let at = positions[f];
        for (const [buffer, length] of iovs(ptr, n)) {
          const put = fs.writeSync(f, u8(), buffer, length, Number(at));
          total += put; at += BigInt(put);
        }
        positions[f] = at;
      }
      view().setUint32(out, total, true);
      return 0;
    }),
    path_open: guarded((dirfd, _lookup, ptr, len, oflags, _base, _inheriting, _fdflags, out) => {
      const full = resolve(dirfd, ptr, len);
      if (full === null) return E.NOTCAPABLE;
      const { O_RDWR, O_RDONLY, O_DIRECTORY, O_CREAT, O_EXCL, O_TRUNC, O_NOFOLLOW } = fs.constants;
      let flags = (oflags & 2 ? O_RDONLY | O_DIRECTORY : O_RDWR) | (O_NOFOLLOW ?? 0);
      if (oflags & 1) flags |= O_CREAT;
      if (oflags & 4) flags |= O_EXCL;
      if (oflags & 8) flags |= O_TRUNC;
      let f;
      try { f = fs.openSync(full, flags, 0o600); } catch (error) {
        if (error.code !== 'EISDIR' || oflags & 2) throw error;
        f = fs.openSync(full, O_RDONLY);
      }
      if (f >= FDS) { fs.closeSync(f); return E.NOSPC; }
      if (path.basename(full) === 'owner.lock' && !claim(f, fs.fstatSync(f, { bigint: true }).ino)) {
        fs.closeSync(f);
        return E.BUSY;
      }
      positions[f] = 0n;
      Atomics.store(owned, f, 1);
      view().setUint32(out, f + FD_OFFSET, true);
      return 0;
    }),
    path_create_directory: inside(full => { fs.mkdirSync(full, { mode: 0o700 }); return 0; }),
    path_filestat_get: guarded((dirfd, flags, ptr, len, out) => {
      const full = resolve(dirfd, ptr, len);
      if (full === null) return E.NOTCAPABLE;
      filestat(out, flags & 1 ? fs.statSync(full) : fs.lstatSync(full));
      return 0;
    }),
    path_filestat_set_times: () => 0,
    path_readlink: () => E.INVAL,
    path_remove_directory: inside(full => { fs.rmdirSync(full); return 0; }),
    path_rename: guarded((fromFd, fromPtr, fromLen, toFd, toPtr, toLen) => {
      const from = resolve(fromFd, fromPtr, fromLen), to = resolve(toFd, toPtr, toLen);
      if (from === null || to === null) return E.NOTCAPABLE;
      fs.renameSync(from, to);
      return 0;
    }),
    path_unlink_file: inside(full => { fs.unlinkSync(full); return 0; }),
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
}

/**
 * Instantiates one thread's copy of the engine over the shared memory. `spawn` starts
 * an engine thread; it always runs on the main thread (see createEngine in node.js).
 */
export function instantiate({ module, memory, root, shared, threads }, spawn) {
  return new WebAssembly.Instance(module, {
    env: { memory },
    wasi_snapshot_preview1: wasiImports(memory, root, shared),
    wasi: {
      'thread-spawn': arg => {
        const tid = Atomics.add(new Int32Array(threads), 0, 1) + 1;
        spawn(tid, arg);
        return tid;
      },
    },
  });
}
