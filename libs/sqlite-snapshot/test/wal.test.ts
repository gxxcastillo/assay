// The write-ahead-log reader against the damage and oddities a real WAL can have. Each test starts from a
// WAL that SQLite wrote for an invented database and rewrites it with valid checksums (wal-fixtures.ts), so
// a failure names the one property being changed. The contract under test: the snapshot is exactly the
// last transaction that SQLite's own recovery would accept.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSnapshot, SnapshotFormatError } from "../src/index";
import { readCommittedImage } from "../src/snapshot";
import { DB, writeWalOnlyStore } from "./fixtures";
import { buildWal, parseWal, transactions, WAL_MAGIC_BIG, type WalFrame } from "./wal-fixtures";

let root: string;
let placed = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "assay-wal-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The three-row database as SQLite left it, parsed: its first transaction creates the table. */
function original() {
  const written = writeWalOnlyStore(root, 3);
  const database = readFileSync(written.path);
  const wal = readFileSync(`${written.path}-wal`);
  const parsed = parseWal(wal);
  return { database, wal, ...parsed, groups: transactions(parsed.frames) };
}

/** Writes a database file (and a WAL, when given) into a fresh directory and returns the database's path. */
function place(database: Buffer, wal?: Buffer): string {
  const directory = join(root, `placed-${++placed}`);
  mkdirSync(directory);
  const path = join(directory, DB);
  writeFileSync(path, database);
  if (wal !== undefined) writeFileSync(`${path}-wal`, wal);
  return path;
}

function ids(path: string): number[] {
  const db = openSnapshot(path);
  try {
    return db
      .query<{ id: number }, []>("select id from items order by id")
      .all()
      .map((row) => row.id);
  } finally {
    db.close();
  }
}

describe("which WAL frames count as committed", () => {
  test("the rebuilt WAL reads the same as SQLite's own (the baseline for the cases below)", () => {
    const { database, pageSize, groups } = original();

    const path = place(database, buildWal({ pageSize, frames: groups.flat() }));

    expect(ids(path)).toEqual([1, 2, 3]);
  });

  test("frames left over from before a WAL reset (other salts) are ignored, even when they commit and their checksums chain", () => {
    const { database, pageSize, groups } = original();
    const live = groups.slice(0, -1).flat();
    const stale = (groups.at(-1) ?? []).map((frame): WalFrame => ({ ...frame, salt: [0xdead, 0xbeef] }));

    const path = place(database, buildWal({ pageSize, frames: [...live, ...stale] }));

    // Without the salt check the stale transaction would add the third row.
    expect(ids(path)).toEqual([1, 2]);
  });

  test("a bad checksum in the middle stops replay at the last valid commit, so later valid-looking commits are not applied", () => {
    const { database, wal, pageSize, groups } = original();
    // Damage one byte of a page in the second-to-last transaction.
    const damaged = Buffer.from(wal);
    const frameBytes = 24 + pageSize;
    const firstOfDamaged = groups.slice(0, -2).reduce((n, group) => n + group.length, 0);
    const at = 32 + firstOfDamaged * frameBytes + 24 + 100;
    damaged.writeUInt8(damaged.readUInt8(at) ^ 0xff, at);

    const path = place(database, damaged);
    const expected = place(database, buildWal({ pageSize, frames: groups.slice(0, -2).flat() }));

    expect(ids(path)).toEqual(ids(expected));
    expect(ids(path)).toEqual([1]);
  });

  test("a frame for a page beyond the committed database size is not applied, and does not grow the image", () => {
    const { database, pageSize, groups } = original();
    const last = groups.at(-1) ?? [];
    const size = last.at(-1)?.commit ?? 0;
    const beyond: WalFrame = { page: size + 5, commit: 0, data: Buffer.alloc(pageSize, 0xab) };
    const frames = [...groups.slice(0, -1).flat(), beyond, ...last];

    const path = place(database, buildWal({ pageSize, frames }));

    expect(readCommittedImage(path).length).toBe(size * pageSize);
    expect(ids(path)).toEqual([1, 2, 3]);
  });

  test("a WAL whose checksums are summed big-endian (magic 0x377f0683) is read the same", () => {
    const { database, pageSize, groups } = original();
    const wal = buildWal({ pageSize, frames: groups.flat(), bigEndian: true });
    expect(wal.readUInt32BE(0)).toBe(WAL_MAGIC_BIG);

    expect(ids(place(database, wal))).toEqual([1, 2, 3]);
  });
});

describe("a WAL and a database that disagree", () => {
  test("a page size in the database header that differs from the WAL's is refused, not guessed", () => {
    const { database, wal } = original();
    const other = Buffer.from(database);
    other.writeUInt16BE(8192, 16);

    expect(() => openSnapshot(place(other, wal))).toThrow(SnapshotFormatError);
    expect(() => openSnapshot(place(other, wal))).toThrow(/page size/);
  });

  test("a WAL header that states another page size is refused too", () => {
    const { database, pageSize, groups } = original();
    const wal = buildWal({ pageSize, frames: groups.flat(), statedPageSize: 8192 });

    expect(() => openSnapshot(place(database, wal))).toThrow(/page size/);
  });
});

describe("a committed size the files cannot back", () => {
  /** The frames with the last frame's commit size replaced (the checksums are rewritten to match). */
  function withCommittedSize(size: number) {
    const { database, pageSize, groups } = original();
    const frames = groups.flat();
    const last = frames.at(-1) as WalFrame;
    return {
      database,
      pageSize,
      frames,
      wal: buildWal({ pageSize, frames: [...frames.slice(0, -1), { ...last, commit: size }] }),
    };
  }

  test("an enormous size in a commit frame is refused as a format error, without allocating an image for it", () => {
    const { database, wal } = withCommittedSize(0xfffffff0);

    expect(() => readCommittedImage(place(database, wal))).toThrow(SnapshotFormatError);
    expect(() => readCommittedImage(place(database, wal))).toThrow(/4294967280 pages/);
  });

  test("a size one page beyond what the files hold is refused, not filled with a zero page", () => {
    const { database, pageSize, frames } = withCommittedSize(0);
    const size = (frames.at(-1) as WalFrame).commit;
    const wal = buildWal({
      pageSize,
      frames: [...frames.slice(0, -1), { ...(frames.at(-1) as WalFrame), commit: size + 1 }],
    });

    expect(() => openSnapshot(place(database, wal))).toThrow(SnapshotFormatError);
    expect(() => openSnapshot(place(database, wal))).toThrow(/committed at 3 pages/);
  });

  test("a database file cut to its header, with the first page nowhere in the log, is refused", () => {
    const { database, pageSize, groups } = original();
    const withoutFirstPage = groups.flat().filter((frame) => frame.page !== 1);

    const path = place(database.subarray(0, 100), buildWal({ pageSize, frames: withoutFirstPage }));

    expect(() => openSnapshot(path)).toThrow(SnapshotFormatError);
    expect(() => openSnapshot(path)).toThrow(/pages/);
  });

  test("a database file cut to its header and no log at all has no complete first page", () => {
    const { database } = original();

    expect(() => openSnapshot(place(database.subarray(0, 100)))).toThrow(SnapshotFormatError);
    expect(() => openSnapshot(place(database.subarray(0, 100)))).toThrow(/complete first page/);
  });

  test("a database cut short is still rebuilt when the log holds every page it lacks", () => {
    const { database, pageSize, groups } = original();

    const path = place(database.subarray(0, 100), buildWal({ pageSize, frames: groups.flat() }));

    expect(ids(path)).toEqual([1, 2, 3]);
  });
});

describe("the WAL header", () => {
  test("a header whose checksum does not verify is ignored, whatever else it states: the WAL is empty", () => {
    const { database, wal } = original();
    const damaged = Buffer.from(wal);
    damaged.writeUInt32BE(9999999, 4); // an unknown format version, checksum left as it was

    const withDamaged = place(database, damaged);
    const withoutWal = place(database);

    expect(readCommittedImage(withDamaged).equals(readCommittedImage(withoutWal))).toBe(true);
  });

  test("a header that verifies but states an unsupported format version is refused", () => {
    const { database, pageSize, groups } = original();
    const wal = buildWal({ pageSize, frames: groups.flat(), formatVersion: 3008000 });

    expect(() => openSnapshot(place(database, wal))).toThrow(SnapshotFormatError);
    expect(() => openSnapshot(place(database, wal))).toThrow(/format version/);
  });
});

describe("an empty main database file", () => {
  test("is rebuilt from the WAL when the WAL commits the first page", () => {
    const { wal } = original();

    const path = place(Buffer.alloc(0), wal);

    expect(ids(path)).toEqual([1, 2, 3]);
    expect(readFileSync(path).length).toBe(0); // read only: nothing was written back
  });

  test("is refused clearly when there is no WAL", () => {
    expect(() => openSnapshot(place(Buffer.alloc(0)))).toThrow(SnapshotFormatError);
    expect(() => openSnapshot(place(Buffer.alloc(0)))).toThrow(/empty/);
  });

  test("is refused clearly when the WAL commits pages but not the first", () => {
    const { pageSize, groups } = original();
    const withoutFirstPage = groups.flat().filter((frame) => frame.page !== 1);

    const path = place(Buffer.alloc(0), buildWal({ pageSize, frames: withoutFirstPage }));

    expect(() => openSnapshot(path)).toThrow(SnapshotFormatError);
    expect(() => openSnapshot(path)).toThrow(/empty/);
  });
});
