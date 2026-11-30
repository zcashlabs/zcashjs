// An in-memory StorageBackend for encrypted-storage tests.
export function memoryHost(files = new Map()) {
  let next = 1;
  const handles = new Map();
  const host = {
    files,
    owned: true,
    open(path, make) {
      if (!files.has(path)) {
        if (!make) throw Object.assign(Error('missing'), { code: 'ENOENT' });
        files.set(path, new Uint8Array(0));
      }
      const handle = next++;
      handles.set(handle, path);
      return handle;
    },
    close(handle) { handles.delete(handle); },
    read(handle, target, at) {
      const data = files.get(handles.get(handle));
      const count = Math.max(0, Math.min(target.length, data.length - at));
      target.set(data.subarray(at, at + count));
      return count;
    },
    write(handle, source, at) {
      const path = handles.get(handle);
      let data = files.get(path);
      if (at + source.length > data.length) {
        const grown = new Uint8Array(at + source.length);
        grown.set(data);
        data = grown;
      }
      data.set(source, at);
      files.set(path, data);
      return source.length;
    },
    truncate(handle, size) {
      const path = handles.get(handle), data = files.get(path);
      const next = new Uint8Array(size);
      next.set(data.subarray(0, Math.min(size, data.length)));
      files.set(path, next);
    },
    sync() {},
    size(handle) { return files.get(handles.get(handle)).length; },
    delete(path) { files.delete(path); },
    access(path) { return files.has(path); },
    release() { host.owned = false; },
  };
  return host;
}
