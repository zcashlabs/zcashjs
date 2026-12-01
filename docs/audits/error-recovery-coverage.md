# Error recovery: what runs against real storage

This answers #11: which recovery scenarios have maintained tests against real native
storage and real files, and which still inject the failure. Run them with
`npm run build` and `node --test`; the native ones with `cargo test` in `bindings/`
(core tests need `WALLET_TEST_ROOT`).

## Real files and the real native runtime

| Scenario | Code and recovery | Test |
|---|---|---|
| Truncated, garbage or non-database `wallet.db` | `STORAGE_ERROR`; the file is left unchanged and the wallet reopens once it is repaired | `tests/wallet/damaged-storage.test.js`, `bindings/crates/native/tests/storage.rs` (`damaged_wallet_files_fail_closed_and_recover`) |
| Wallet from a newer schema (unknown migration) | `SCHEMA_MISMATCH`, shown as `MIGRATION_REQUIRED` | same native test (`future-migration`) |
| Rows violating their own CHECK constraints | `STORAGE_ERROR`; dropped rows or extra columns stay `SCHEMA_MISMATCH` | `bindings/tests/wallet-views/native.rs` (`revision_legacy_migration_and_corrupt_row_admission`) |
| Unsynced journal header after a power loss | Treated as empty; the wallet opens | `tests/wallet/encrypted-storage.test.js`, native `storage.rs` (`unsynced_journal_header_is_empty_not_a_wrong_key`) |
| Wrong key, missing key, key for a plaintext wallet | `STORAGE_KEY_MISMATCH` | `tests/wallet/encrypted-storage.test.js`, `tests/wallet/opfs-encryption.check.js` (Firefox OPFS) |
| Planted WAL or shared-memory files | `STORAGE_ERROR` | native `storage.rs` (`planted_wal_files_are_refused`) |
| Retained payment blocking account removal | `ACCOUNT_BUSY`; removal succeeds after abandoning | `tests/network-parameters/account-remove.test.js` (RC4 wallet fixture) |
| Retained payments after migration: exact bytes, idempotency, exhausted retry budget | Preserved; no replay | `tests/network-parameters/legacy-payments.test.js` |
| No-op retries | The revision is unchanged, so reviewed proposals stay valid | `tests/network-parameters/revision-noop.test.js` |
| A worker that dies without closing | The wallet reopens in the same process | `tests/wallet/bun-lease.test.js`, `tests/wallet/runtime-owner.test.js` |

## Still injected

| Scenario | Why | Test |
|---|---|---|
| Storage exhaustion (`ENOSPC`, `EDQUOT`, OPFS `QuotaExceededError`) | Producing a real full disk needs a size-limited filesystem (root on Linux) or filling the browser's quota; the codes are classified from the real error objects at acquisition | `tests/wallet/runtime-owner.test.js`, `tests/wallet/views-worker.js` (`fault: 'quota'`) |
| Uncertain submission (`SUBMISSION_UNKNOWN`), rejected and expired transactions | Needs a node that times out or rejects at a chosen moment; covered at the worker boundary, and live on Regtest by the THS lifecycle | `tests/wallet/host.test.js`, `tests/wallet/payments.test.js` |

Later native writes that run out of space report `STORAGE_ERROR`, not `STORAGE_QUOTA`:
the storage VFS reports any failed write to SQLite as an I/O error, so a full disk
can't be told apart from other write failures there.
