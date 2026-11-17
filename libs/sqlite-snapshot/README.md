# @assay/sqlite-snapshot

A consistent, read-only, in-memory copy of a live SQLite database, made without touching the database. Adapters use it to import from the store of a running application.

```ts
import { openSnapshot, SnapshotError } from "@assay/sqlite-snapshot";

try {
  const db = openSnapshot("/path/to/app.db"); // a bun:sqlite Database, private to the caller
  try {
    const rows = db.query("select id from items").all();
  } finally {
    db.close();
  }
} catch (error) {
  if (error instanceof SnapshotError) {
    // the source could not be read as a consistent database; error.message says why and names no content
  }
}
```

## How it reads

The source is only ever read as plain files. SQLite itself is never pointed at it, because even a read-only SQLite connection to a WAL database writes to the `-shm` wal-index and can create `-shm` or `-wal` files beside the database. The database, its `-wal` and its `-shm` keep their bytes and metadata; nothing is created, locked or written.

The committed state is rebuilt in memory as SQLite's own recovery does it: the database file overlaid with every frame of the `-wal` file up to its last valid commit frame (frames are accepted while their salts match the WAL header and the running checksum chain holds). A transaction that has not committed is not visible, and a WAL whose last transaction was cut short yields the state before it. A database whose main file is still empty because everything is in the WAL is rebuilt from the WAL when it commits the first page. The image is opened as a private, read-only in-memory database, so every query sees one snapshot and a later commit by the writer does not change it.

A writer may commit, or a checkpoint may copy pages into the database file, while the files are read. The `-wal` and the database file are therefore read twice, and the image is used only when both reads agree; otherwise the read is retried (8 attempts, with growing pauses) and finally refused. The reads and the pauses are synchronous.

## Refusals

Every refusal is a `SnapshotError`, so one `instanceof` classifies them:

- `SnapshotFormatError`: not a SQLite database file, a damaged or unsupported WAL header, a WAL and a database that disagree about the page size, a main file that is empty or cut short with nothing committed in the WAL to make up for it, or a committed size the files cannot back (every page up to the committed size must be in the database file or the log, so a damaged size is refused before any image is allocated instead of being filled with zero pages). Damaged bytes that fail in any other way are reported as a `SnapshotFormatError` too, never as a bare `RangeError`.
- `SnapshotBusyError`: the files kept changing for every attempt. Try again when the writer is idle.
- `SnapshotReadError`: a source file could not be read. Only a plain error code is reported (`ENOENT`, `EACCES`), never a path or any other detail.

Anything else thrown is a bug or an environment failure, not a refusal.

Not covered: the files are checked for agreement by reading each twice, which is not an atomic snapshot across a checkpoint that rewrites identical bytes, and a WAL with a verified header but another page size and no frames is refused although SQLite would treat it as empty.

## Tests

`test/` writes small WAL databases with one generic table, rewrites their WAL with valid checksums to produce each kind of damage, and runs a writer in a child process to check that a read during writes is a whole committed prefix or a busy refusal. It never uses a consumer's data.
