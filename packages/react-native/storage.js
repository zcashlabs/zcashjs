// noBackupDirectory(): the platform directory for the wallet database and proving
// parameters that the OS keeps out of backups. iOS: Library/Application Support/zcash.js,
// excluded with NSURLIsExcludedFromBackupKey; Android: noBackupFilesDir/zcash.js.
// Created if missing; the path is absolute, without a file:// scheme.
const name = require('./package.json').name;

function failure(message, cause) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { name: 'ZakuraNativeError' });
}

/** Reads the directory from the NativeZakuraStorage module `load` returns. */
module.exports = function noBackupDirectory(load) {
  let storage;
  try { storage = load(); }
  catch (error) {
    throw failure(`${name}: the storage module is not in the app; rebuild the app after installing ${name} (${error?.message ?? error})`, error);
  }
  const path = storage.noBackupDirectory();
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw failure(`${name}: the native module returned no absolute no-backup directory`);
  }
  return path.replace(/\/+$/, '');
};
