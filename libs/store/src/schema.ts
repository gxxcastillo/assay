import type { Database } from "bun:sqlite";
import { NotAStoreError, UnsupportedStoreVersionError } from "./errors";

// The on-disk layout of schema version 1. The version lives in SQLite's `user_version` header field
// so it can be read before anything else in the file is interpreted, and `application_id` marks the
// file as an Assay store.

export const STORE_SCHEMA_VERSION = 1;
export const SUPPORTED_STORE_VERSIONS: readonly number[] = [1];
/** "ASSY" */
export const APPLICATION_ID = 0x41535359;

const DDL = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- One row per import that changed something. A batch that was already fully known leaves no row.
CREATE TABLE imports (
  id INTEGER PRIMARY KEY,
  imported_at TEXT NOT NULL
);

-- Every stored version of every record. "identity" is the logical identity; versions of one identity
-- are ordered by seq, and the first is the default. "body" is the record as first presented.
CREATE TABLE records (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  identity TEXT NOT NULL,
  run_identity TEXT,
  arm_id TEXT,
  trial TEXT,
  body TEXT NOT NULL,
  import_id INTEGER NOT NULL REFERENCES imports(id)
);
CREATE INDEX records_identity ON records(identity, seq);
CREATE INDEX records_kind ON records(kind, seq);
CREATE INDEX records_run ON records(kind, run_identity, arm_id);
CREATE INDEX records_trial ON records(trial);

-- Exact-version references between records.
CREATE TABLE links (
  from_id TEXT NOT NULL REFERENCES records(id),
  relation TEXT NOT NULL,
  to_id TEXT NOT NULL,
  PRIMARY KEY (from_id, relation, to_id)
);
CREATE INDEX links_to ON links(to_id);

-- Physical locations and import attempts: provenance only, never part of identity or the digest.
CREATE TABLE sightings (
  record_id TEXT NOT NULL REFERENCES records(id),
  locator TEXT NOT NULL,
  source_id TEXT NOT NULL,
  attempt TEXT,
  import_id INTEGER NOT NULL REFERENCES imports(id),
  PRIMARY KEY (record_id, locator, source_id)
);

-- Lifecycle of runs still in progress. Mutable, and deliberately apart from the immutable records.
CREATE TABLE active_runs (
  run_identity TEXT PRIMARY KEY,
  suite TEXT NOT NULL,
  run_key TEXT NOT NULL,
  state TEXT NOT NULL,
  completed INTEGER,
  total INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE restriction (
  project TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  since TEXT NOT NULL
);
`;

interface FileState {
  readonly applicationId: number;
  readonly userVersion: number;
  readonly objects: number;
}

function readState(db: Database, path: string): FileState {
  try {
    const applicationId = (db.query("PRAGMA application_id").get() as { application_id: number })
      .application_id;
    const userVersion = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    const objects = (db.query("SELECT count(*) AS n FROM sqlite_master").get() as { n: number }).n;
    return { applicationId, userVersion, objects };
  } catch (error) {
    if ((error as { code?: string }).code === "SQLITE_NOTADB") {
      throw new NotAStoreError(path, "the file is not a database");
    }
    throw error;
  }
}

const isBlank = (s: FileState): boolean => s.objects === 0 && s.applicationId === 0 && s.userVersion === 0;

function assertSupported(path: string, s: FileState): void {
  if (s.applicationId !== APPLICATION_ID) {
    throw new NotAStoreError(path, "it is a database, but not one Assay created");
  }
  if (!SUPPORTED_STORE_VERSIONS.includes(s.userVersion)) {
    throw new UnsupportedStoreVersionError(path, s.userVersion, SUPPORTED_STORE_VERSIONS);
  }
}

/**
 * Switches the file to write-ahead logging, which lets readers proceed while a writer works. The
 * switch needs a moment of exclusive access and SQLite reports "busy" at once instead of waiting
 * when another connection is opening the same new file, so it is retried until the timeout.
 */
function enableWriteAheadLog(db: Database, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const current = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
      if (current.journal_mode.toLowerCase() !== "wal") db.run("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY") || Date.now() >= deadline) throw error;
      Bun.sleepSync(10);
    }
  }
}

/**
 * Checks an opened database file that must already be an Assay store, without changing anything in
 * it: no journal-mode switch, no schema. A blank file (empty, or a database with no tables) is not a
 * store, and neither is any other file; an unsupported version is refused. Returns the project the
 * store belongs to.
 */
export function inspectExistingDatabase(db: Database, path: string): string {
  const state = readState(db, path);
  if (isBlank(state)) throw new NotAStoreError(path, "the file is empty; no store was ever created here");
  assertSupported(path, state);
  const row = db.query("SELECT value FROM meta WHERE key = 'project'").get() as { value: string } | null;
  if (row === null) throw new NotAStoreError(path, "it records no project");
  return row.value;
}

/**
 * Prepares an opened database file: creates the schema when the file is blank, and otherwise refuses
 * a file that is not an Assay store or is at an unsupported version before changing anything in it.
 * Returns the project a store belongs to, binding it on creation.
 */
export function prepareDatabase(db: Database, path: string, project: string, busyTimeoutMs: number): string {
  const first = readState(db, path);
  if (!isBlank(first)) assertSupported(path, first);

  enableWriteAheadLog(db, busyTimeoutMs);
  db.run("PRAGMA synchronous = FULL");

  if (isBlank(first)) {
    // Two processes may create the same store at once; the second finds it already made.
    db.transaction(() => {
      const again = readState(db, path);
      if (!isBlank(again)) {
        assertSupported(path, again);
        return;
      }
      db.run(DDL);
      db.run(`PRAGMA application_id = ${APPLICATION_ID}`);
      db.run(`PRAGMA user_version = ${STORE_SCHEMA_VERSION}`);
      db.query("INSERT INTO meta (key, value) VALUES ('project', ?)").run(project);
    }).immediate();
  }

  const row = db.query("SELECT value FROM meta WHERE key = 'project'").get() as { value: string } | null;
  if (row === null) throw new NotAStoreError(path, "it records no project");
  return row.value;
}
