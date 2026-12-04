// The voting engine's file system in a browser: one worker owns every OPFS handle
// (synchronous access handles are exclusive per file) and serves the WASI file calls
// of all engine threads (browser-wasi.js). It writes results straight into the
// engine's shared memory, then wakes the calling thread. Calls run one at a time, so
// each is atomic (SQLite's dot-file locks rely on mkdir failing when the lock exists).
//
// The engine's `/` is an OPFS directory. OPFS has no links, so paths stay inside it.
// `owner.lock` is the engine's wallet-ownership lock: one open per path here, and the
// open sync handle keeps other tabs out.
const E = {
  SUCCESS: 0, BADF: 8, BUSY: 10, EXIST: 20, INVAL: 28, IO: 29, ISDIR: 31, NOENT: 44, NOSPC: 51,
  NOTDIR: 54, NOTEMPTY: 55, NOTCAPABLE: 76,
};
const errno = error => ({
  NotFoundError: E.NOENT, TypeMismatchError: E.NOTDIR, NoModificationAllowedError: E.BUSY,
  InvalidModificationError: E.NOTEMPTY, QuotaExceededError: E.NOSPC, InvalidStateError: E.BADF,
})[error?.name] ?? (typeof error === 'number' ? error : E.IO);

let memory, root;
const fds = new Map();      // fd -> { kind: 'file' | 'dir', path, entry?, dir?, position }
const files = new Map();    // path -> { handle, access, refs }
let nextFd = 16;
const u8 = () => new Uint8Array(memory.buffer), view = () => new DataView(memory.buffer);

// Inode numbers: stable per path for this session (SQLite only compares them).
const inodes = new Map();
const inode = path => { if (!inodes.has(path)) inodes.set(path, BigInt(inodes.size + 1)); return inodes.get(path); };

function parts(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return out;
}
async function directory(names, create = false) {
  let dir = root;
  for (const name of names) dir = await dir.getDirectoryHandle(name, { create });
  return dir;
}
// The entry at `path`: { parent, name, kind, handle } or undefined if it does not exist.
async function lookup(path) {
  const names = parts(path);
  if (!names.length) return { parent: null, name: '', kind: 'dir', handle: root };
  const parent = await directory(names.slice(0, -1));
  const name = names.at(-1);
  try { return { parent, name, kind: 'file', handle: await parent.getFileHandle(name) }; } catch (error) {
    if (error.name !== 'TypeMismatchError' && error.name !== 'NotFoundError') throw error;
  }
  try { return { parent, name, kind: 'dir', handle: await parent.getDirectoryHandle(name) }; } catch (error) {
    if (error.name === 'NotFoundError' || error.name === 'TypeMismatchError') return undefined;
    throw error;
  }
}
const key = path => parts(path).join('/');

function filestat(ptr, { kind, size, path }) {
  const v = view();
  v.setBigUint64(ptr, 1n, true);
  v.setBigUint64(ptr + 8, inode(key(path)), true);
  v.setUint8(ptr + 16, kind === 'dir' ? 3 : 4);
  v.setBigUint64(ptr + 24, 1n, true);
  v.setBigUint64(ptr + 32, BigInt(size), true);
  const now = BigInt(Date.now()) * 1000000n;
  for (const at of [40, 48, 56]) v.setBigUint64(ptr + at, now, true);
}
const iovs = (ptr, n) => Array.from({ length: n }, (_, i) => [view().getUint32(ptr + 8 * i, true), view().getUint32(ptr + 8 * i + 4, true)]);
const file = fd => {
  const entry = fds.get(fd);
  if (!entry) throw E.BADF;
  if (entry.kind !== 'file') throw E.ISDIR;
  return entry;
};

const calls = {
  async path_open([dirfd, , , , oflags, , , , out], [path]) {
    if (dirfd !== 3) return E.NOTCAPABLE;
    const id = key(path);
    let found = await lookup(path);
    if (found && oflags & 4) return E.EXIST;
    if (!found || found.kind === 'file') {
      if (oflags & 2) return found ? E.NOTDIR : E.NOENT;
      if (!found) {
        if (!(oflags & 1)) return E.NOENT;
        const names = parts(path);
        const parent = await directory(names.slice(0, -1));
        found = { kind: 'file', handle: await parent.getFileHandle(names.at(-1), { create: true }) };
      }
      let shared = files.get(id);
      if (shared && id.split('/').at(-1) === 'owner.lock') return E.BUSY;
      if (!shared) {
        shared = { handle: found.handle, access: await found.handle.createSyncAccessHandle(), refs: 0 };
        files.set(id, shared);
      }
      shared.refs++;
      if (oflags & 8) shared.access.truncate(0);
      const fd = nextFd++;
      fds.set(fd, { kind: 'file', path: id, entry: shared, position: 0 });
      view().setUint32(out, fd, true);
      return 0;
    }
    const fd = nextFd++;
    fds.set(fd, { kind: 'dir', path: id, dir: found.handle, position: 0 });
    view().setUint32(out, fd, true);
    return 0;
  },
  async fd_close([fd]) {
    const entry = fds.get(fd);
    if (!entry) return E.BADF;
    fds.delete(fd);
    if (entry.kind === 'file' && --entry.entry.refs === 0) {
      entry.entry.access.close();
      if (files.get(entry.path) === entry.entry) files.delete(entry.path);
    }
    return 0;
  },
  async fd_fdstat_get([fd, ptr]) {
    const entry = fd === 3 ? { kind: 'dir' } : fds.get(fd);
    if (!entry) return E.BADF;
    const v = view();
    v.setUint8(ptr, entry.kind === 'dir' ? 3 : 4); v.setUint16(ptr + 2, 0, true);
    v.setBigUint64(ptr + 8, 0xffffffffn, true); v.setBigUint64(ptr + 16, 0xffffffffn, true);
    return 0;
  },
  async fd_filestat_get([fd, ptr]) {
    if (fd === 3) { filestat(ptr, { kind: 'dir', size: 0, path: '' }); return 0; }
    const entry = fds.get(fd);
    if (!entry) return E.BADF;
    filestat(ptr, { kind: entry.kind, size: entry.kind === 'file' ? entry.entry.access.getSize() : 0, path: entry.path });
    return 0;
  },
  async fd_filestat_set_size([fd, size]) { file(fd).entry.access.truncate(Number(size)); return 0; },
  async fd_sync([fd]) { const entry = fds.get(fd); if (entry?.kind === 'file') entry.entry.access.flush(); return entry ? 0 : E.BADF; },
  async fd_seek([fd, offset, whence, out]) {
    const entry = file(fd);
    const base = whence === 0 ? 0 : whence === 1 ? entry.position : entry.entry.access.getSize();
    const next = base + Number(offset);
    if (next < 0) return E.INVAL;
    entry.position = next;
    view().setBigUint64(out, BigInt(next), true);
    return 0;
  },
  async fd_read([fd, ptr, n, out]) {
    const entry = file(fd);
    let total = 0;
    for (const [buffer, length] of iovs(ptr, n)) {
      const bytes = new Uint8Array(length);
      const got = entry.entry.access.read(bytes, { at: entry.position });
      u8().set(bytes.subarray(0, got), buffer);
      total += got; entry.position += got;
      if (got < length) break;
    }
    view().setUint32(out, total, true);
    return 0;
  },
  async fd_write([fd, ptr, n, out]) {
    const entry = file(fd);
    let total = 0;
    for (const [buffer, length] of iovs(ptr, n)) {
      const put = entry.entry.access.write(u8().slice(buffer, buffer + length), { at: entry.position });
      total += put; entry.position += put;
    }
    view().setUint32(out, total, true);
    return 0;
  },
  async path_create_directory([dirfd], [path]) {
    if (dirfd !== 3) return E.NOTCAPABLE;
    if (await lookup(path)) return E.EXIST;
    const names = parts(path);
    await (await directory(names.slice(0, -1))).getDirectoryHandle(names.at(-1), { create: true });
    return 0;
  },
  async path_filestat_get([dirfd, , , , out], [path]) {
    if (dirfd !== 3) return E.NOTCAPABLE;
    const found = await lookup(path);
    if (!found) return E.NOENT;
    const open = files.get(key(path));
    const size = found.kind === 'dir' ? 0 : open ? open.access.getSize() : (await found.handle.getFile()).size;
    filestat(out, { kind: found.kind, size, path });
    return 0;
  },
  async path_remove_directory([dirfd], [path]) {
    if (dirfd !== 3) return E.NOTCAPABLE;
    const found = await lookup(path);
    if (!found) return E.NOENT;
    if (found.kind !== 'dir') return E.NOTDIR;
    await found.parent.removeEntry(found.name);
    return 0;
  },
  async path_unlink_file([dirfd], [path]) {
    if (dirfd !== 3) return E.NOTCAPABLE;
    const found = await lookup(path);
    if (!found) return E.NOENT;
    if (found.kind === 'dir') return E.ISDIR;
    const open = files.get(key(path));
    if (open) { open.access.close(); files.delete(key(path)); }
    await found.parent.removeEntry(found.name);
    return 0;
  },
  async path_rename([fromFd, , , toFd], [from, to]) {
    if (fromFd !== 3 || toFd !== 3) return E.NOTCAPABLE;
    const found = await lookup(from);
    if (!found) return E.NOENT;
    if (found.kind !== 'file' || files.has(key(from))) return E.BUSY;
    const names = parts(to);
    const target = await (await directory(names.slice(0, -1))).getFileHandle(names.at(-1), { create: true });
    const writable = await target.createWritable();
    await writable.write(await found.handle.getFile());
    await writable.close();
    await found.parent.removeEntry(found.name);
    return 0;
  },
};

let queue = Promise.resolve();
function serve(port, cell) {
  const state = new Int32Array(cell);
  port.onmessage = ({ data: { name, args, paths } }) => {
    queue = queue.then(async () => {
      let result;
      try { result = await calls[name](args, paths); } catch (error) { result = errno(error); }
      Atomics.store(state, 1, result);
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 0);
    });
  };
}

self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    memory = data.memory;
    try {
      root = await navigator.storage.getDirectory();
      root = await directory(parts(data.directory), true);
      self.postMessage({ type: 'ready' });
    } catch (error) { self.postMessage({ type: 'failed', message: String(error?.message ?? error), code: 'STORAGE_ERROR' }); }
  } else if (data.type === 'connect') serve(data.port, data.cell);
};
