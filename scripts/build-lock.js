// An exclusive lock file shared by build processes, so two builds of one output wait
// for each other instead of deleting each other's work. The file names its owner; a lock
// whose owner process has exited on this host is stale and taken over.
import { hostname } from 'node:os';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const pause = milliseconds => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
};

/**
 * Blocks until this process holds `path`, then returns its release function. `label`
 * names what is being built in the waiting message.
 */
export function acquireLock(path, label, { poll = 1000, log = message => console.error(message) } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const owner = JSON.stringify({ pid: process.pid, host: hostname() });
  const draft = `${path}.${process.pid}.draft`;
  for (let waited = false; ;) {
    // Written whole, then linked into place: link fails if the lock exists, and a reader
    // never sees an empty lock file.
    writeFileSync(draft, owner);
    try {
      linkSync(draft, path);
      return () => { if (readOwner(path) === owner) rmSync(path, { force: true }); };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally { rmSync(draft, { force: true }); }
    const current = readOwner(path);
    if (current === undefined) continue;
    let holder;
    try { holder = JSON.parse(current); } catch { holder = undefined; }
    if (holder?.pid === process.pid && holder.host === hostname()) {
      throw new Error(`${path} is already held by this process`);
    }
    if (holder ? holder.host === hostname() && !alive(holder.pid) : age(path) > 60_000) {
      takeOver(path, current);
      continue;
    }
    if (!waited) {
      waited = true;
      log(`Waiting for another build of ${label} (${holder ? `pid ${holder.pid} on ${holder.host}` : 'unknown owner'}; lock ${path}).`);
    }
    pause(poll);
  }
}

function readOwner(path) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
function age(path) {
  try { return Date.now() - statSync(path).mtimeMs; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

// Moves the stale lock aside rather than deleting it, so a waiter that judged the same
// lock stale cannot delete one a third process has taken since; such a lock is put back.
function takeOver(path, stale) {
  const aside = `${path}.${process.pid}.stale`;
  try { renameSync(path, aside); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try {
    if (readFileSync(aside, 'utf8') !== stale) {
      try { linkSync(aside, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
  } finally { rmSync(aside, { force: true }); }
}
