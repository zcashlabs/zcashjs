/**
 * A persistent app directory that the OS leaves out of backups, created if
 * missing: `Library/Application Support/zcash.js` on iOS, excluded from iCloud and
 * device backups with `NSURLIsExcludedFromBackupKey`, and `zcash.js` in the app's
 * `noBackupFilesDir` on Android. The path is absolute, with no `file://` scheme and no
 * trailing slash. Keep the wallet database and proving parameters in subdirectories.
 */
export function noBackupDirectory(): string;
