// Invented SQLite stores for the snapshot tests: one table, `items(id, body)`, in WAL mode. Nothing here
// knows what a consumer stores; the tests only need rows whose content can be checked.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export const DB = "items.db";

/** A row's body: long enough that a few rows fill a page, and checkable from the id alone. */
export function itemBody(id: number): string {
  return `item-${id}:`.padEnd(900, String.fromCharCode(97 + (id % 26)));
}

/** An open WAL-mode store with an empty `items` table, in `directory`. */
export function openStore(directory: string): Database {
  mkdirSync(directory, { recursive: true });
  const db = new Database(join(directory, DB));
  db.run("pragma journal_mode = wal");
  db.run("create table items (id integer primary key, body text not null)");
  return db;
}

/** An open store whose WAL is never checkpointed, as a busy application's can be. */
export function openLiveStore(directory: string): Database {
  const db = openStore(directory);
  db.run("pragma wal_autocheckpoint = 0");
  return db;
}

/** Appends the next row, in its own transaction, and returns its id. */
export function appendItem(db: Database): number {
  const id =
    (db.query<{ last: number | null }, []>("select max(id) as last from items").get()?.last ?? 0) + 1;
  db.run("insert into items (id, body) values (?, ?)", [id, itemBody(id)]);
  return id;
}

export interface WrittenStore {
  /** The directory holding the database and its `-wal`, and no `-shm`. */
  readonly directory: string;
  /** The database file. */
  readonly path: string;
}

/**
 * A store directory as a crashed or still-running application leaves it: the committed rows exist only
 * in the `-wal` file, the database file is the header written when the store was created, and there is
 * no `-shm`.
 */
export function writeWalOnlyStore(directory: string, rows: number): WrittenStore {
  const work = join(directory, "work");
  const db = openLiveStore(work);
  try {
    for (let i = 0; i < rows; i++) appendItem(db);
    const live = join(directory, "live");
    mkdirSync(live, { recursive: true });
    copyFileSync(join(work, DB), join(live, DB));
    copyFileSync(join(work, `${DB}-wal`), join(live, `${DB}-wal`));
    return { directory: live, path: join(live, DB) };
  } finally {
    db.close();
    rmSync(work, { recursive: true, force: true });
  }
}

/** What a read of the source must leave alone: every file's name, size, mtime and content hash. */
export function fingerprint(directory: string): string[] {
  return readdirSync(directory)
    .sort()
    .map((name) => {
      const path = join(directory, name);
      const { size, mtimeMs } = statSync(path);
      return `${name} ${size} ${mtimeMs} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
    });
}
