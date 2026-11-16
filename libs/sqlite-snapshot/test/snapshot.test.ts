// The read mechanism, against the contract it exists for: a consistent view of a live WAL database that
// includes committed WAL state, never tears across a concurrent writer, and leaves the source's files
// exactly as they were. Databases are written with invented rows in one generic table.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openSnapshot,
  SnapshotBusyError,
  SnapshotError,
  SnapshotFormatError,
  SnapshotReadError,
} from "../src/index";
import { appendItem, DB, fingerprint, itemBody, openLiveStore, writeWalOnlyStore } from "./fixtures";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "assay-snapshot-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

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

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

describe("committed state of a live WAL database", () => {
  test("includes rows that only the WAL holds, without creating or changing any file", () => {
    const db = openLiveStore(root);
    try {
      for (let i = 0; i < 3; i++) appendItem(db);
      expect(statSync(join(root, DB)).size).toBeLessThan(8192); // still just the header page
      const before = fingerprint(root);

      expect(ids(join(root, DB))).toEqual([1, 2, 3]);

      expect(fingerprint(root)).toEqual(before);
    } finally {
      db.close();
    }
  });

  test("reads a database left by an application that is gone: a WAL beside it and no -shm", () => {
    const written = writeWalOnlyStore(root, 2);
    expect(existsSync(`${written.path}-shm`)).toBe(false);
    const before = fingerprint(written.directory);

    expect(ids(written.path)).toEqual([1, 2]);

    expect(fingerprint(written.directory)).toEqual(before);
    expect(existsSync(`${written.path}-shm`)).toBe(false);
  });

  test("a transaction that has not committed is not visible, and a later commit does not change an open snapshot", () => {
    const db = openLiveStore(root);
    try {
      appendItem(db);
      db.run("begin");
      db.run("insert into items (id, body) values (100, 'uncommitted')");
      const snapshot = openSnapshot(join(root, DB));
      db.run("commit");
      appendItem(db);
      try {
        const count = () => snapshot.query<{ c: number }, []>("select count(*) as c from items").get()?.c;
        expect(count()).toBe(1);
        expect(ids(join(root, DB))).toEqual([1, 100, 101]);
        expect(count()).toBe(1);
      } finally {
        snapshot.close();
      }
    } finally {
      db.close();
    }
  });

  test("a WAL whose last transaction was cut short yields the state before it", () => {
    const written = writeWalOnlyStore(root, 3);
    expect(ids(written.path)).toEqual([1, 2, 3]);

    truncateSync(`${written.path}-wal`, statSync(`${written.path}-wal`).size - 10);

    expect(ids(written.path)).toEqual([1, 2]);
  });

  test("a copy of the database and its WAL reads the same as the original", () => {
    const written = writeWalOnlyStore(root, 2);
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    copyFileSync(written.path, join(elsewhere, DB));
    copyFileSync(`${written.path}-wal`, join(elsewhere, `${DB}-wal`));

    expect(ids(join(elsewhere, DB))).toEqual(ids(written.path));
  });

  test("the snapshot is read-only", () => {
    const written = writeWalOnlyStore(root, 1);
    const db = openSnapshot(written.path);
    try {
      expect(() => db.run("delete from items")).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("a source that cannot be read", () => {
  test("a file that is not a SQLite database is a format refusal", () => {
    const path = join(root, DB);
    writeFileSync(path, "this is not a database file, it is only text".repeat(10));
    expect(() => openSnapshot(path)).toThrow(SnapshotFormatError);
  });

  test("a database file that is not there is a read refusal naming the code, not a raw error", () => {
    const missing = join(root, DB);

    expect(() => openSnapshot(missing)).toThrow(SnapshotReadError);
    expect(() => openSnapshot(missing)).toThrow(/ENOENT/);
  });

  test("every refusal is a SnapshotError, so a consumer can classify all three with one instanceof", () => {
    const refusals = [
      new SnapshotFormatError("x"),
      new SnapshotBusyError("x"),
      new SnapshotReadError("x", "EIO"),
    ];
    for (const refusal of refusals) {
      expect(refusal).toBeInstanceOf(SnapshotError);
      expect(refusal).toBeInstanceOf(Error);
    }
    expect(new Error("x")).not.toBeInstanceOf(SnapshotError);
  });

  test("an error code that is not a plain one is not repeated in the message", () => {
    const message = new SnapshotReadError("the database file", "/Users/someone/secret path").message;

    expect(message).toBe("the database file cannot be read (an I/O error)");
  });
});

describe("while a writer keeps committing", () => {
  test("every read is a whole committed prefix or an explicit busy refusal, and a quiet database always reads in full", async () => {
    const rounds: readonly (readonly [number, "passive" | "truncate"])[] = [
      [8, "passive"],
      [8, "truncate"],
      [8, "passive"],
      [8, "truncate"],
      [8, "passive"],
    ];
    const path = join(root, DB);
    const writer = Bun.spawn([process.execPath, join(import.meta.dir, "writer.ts"), root], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    const lines = outputLines(writer.stdout);
    try {
      expect(await lines.next()).toBe("ready");
      let committed = 0; // rows the writer has acknowledged so far
      let previous = 0; // rows the last successful read saw

      // One read through the snapshot. Every row's body is checked against its id and the file's own
      // integrity check must pass, so a torn page or a half-written row fails instead of passing. Busy is
      // the only refusal allowed.
      const read = (): number[] | "busy" => {
        let db: ReturnType<typeof openSnapshot>;
        try {
          db = openSnapshot(path);
        } catch (error) {
          if (error instanceof SnapshotBusyError) return "busy";
          throw error;
        }
        try {
          expect(db.query<{ integrity_check: string }, []>("pragma integrity_check").all()).toEqual([
            { integrity_check: "ok" },
          ]);
          const rows = db
            .query<{ id: number; body: string }, []>("select id, body from items order by id")
            .all();
          for (const row of rows) expect(row.body).toBe(itemBody(row.id));
          return rows.map((row) => row.id);
        } finally {
          db.close();
        }
      };

      for (const [count, checkpoint] of rounds) {
        writer.stdin.write(`rows ${count} ${checkpoint}\n`);
        writer.stdin.flush();
        const done = lines.next();
        let acknowledged = false;
        void done.then(() => {
          acknowledged = true;
        });
        // Reads that overlap the writer. However many fit, each must be a prefix 1..n of what will be
        // committed, never fewer than before.
        do {
          const seen = read();
          if (seen !== "busy") {
            expect(seen).toEqual(range(seen.length));
            expect(seen.length).toBeGreaterThanOrEqual(previous);
            expect(seen.length).toBeLessThanOrEqual(committed + count);
            previous = seen.length;
          }
          await Bun.sleep(1);
        } while (!acknowledged);
        expect(await done).toBe("done");
        committed += count;

        // The writer is idle: nothing may be refused, and every row is there.
        expect(read()).toEqual(range(committed));
        previous = committed;
      }
      expect(committed).toBe(40);
    } finally {
      writer.stdin.end();
      await writer.exited;
    }
    expect(writer.exitCode).toBe(0);
  });
});

/** The lines a child process prints, one `next()` at a time. */
function outputLines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async next(): Promise<string> {
      while (!buffered.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("the writer ended before answering");
        buffered += decoder.decode(chunk.value, { stream: true });
      }
      const end = buffered.indexOf("\n");
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      return line;
    },
  };
}
