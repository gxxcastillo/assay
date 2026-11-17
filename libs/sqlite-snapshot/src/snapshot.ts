/**
 * A consistent, read-only view of a live SQLite database in WAL mode.
 *
 * The source is only ever opened for reading as plain files (`readFileSync`).
 * SQLite itself is never pointed at it, because even a read-only SQLite
 * connection to a WAL database writes to the `-shm` wal-index (read marks,
 * and a rebuild of it when no other connection is open) and can create
 * `-shm`/`-wal` files beside the database. Instead the committed state is
 * rebuilt in memory exactly as SQLite's own recovery does it: the database
 * file overlaid with every frame of the `-wal` file up to its last valid
 * commit frame (frames are accepted while their salts match the WAL header and
 * the running checksum chain holds). The image is then opened as a private
 * in-memory database, so every query sees one snapshot.
 *
 * A writer may commit, or a checkpoint may copy pages into the database file,
 * while the files are read. The `-wal` and database files are therefore read
 * twice and the image is used only when both reads agree; otherwise the read is
 * retried and finally refused as busy.
 */

import { readFileSync } from "node:fs";
import { Database } from "bun:sqlite";

const SQLITE_MAGIC = "SQLite format 3\0";
const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const WAL_MAGIC_LITTLE_ENDIAN_SUMS = 0x377f0682;
const WAL_MAGIC_BIG_ENDIAN_SUMS = 0x377f0683;
const WAL_FORMAT_VERSION = 3007000;
/** SQLite never writes the page that holds this byte offset (its lock-byte page), so no file holds it. */
const LOCK_BYTE_OFFSET = 1073741824;
const READ_ATTEMPTS = 8;
const RETRY_DELAY_MS = 25;

/** Every refusal to read a snapshot: one `instanceof` covers the three kinds below. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotError";
  }
}

/** The source is not a readable SQLite database, or its files are inconsistent. */
export class SnapshotFormatError extends SnapshotError {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotFormatError";
  }
}

/** The files kept changing for every attempt, so no consistent image could be read. */
export class SnapshotBusyError extends SnapshotError {
  constructor(path: string) {
    super(
      `${path} kept changing while it was read (${READ_ATTEMPTS} attempts); try again when its writer is idle`,
    );
    this.name = "SnapshotBusyError";
  }
}

/** A source file could not be read (it vanished, or its permissions changed, after the source was recognised). */
export class SnapshotReadError extends SnapshotError {
  constructor(what: string, code: unknown) {
    // Only the error code is reported, and only when it is a plain one.
    const detail = typeof code === "string" && /^[A-Z0-9_]{1,16}$/.test(code) ? code : "an I/O error";
    super(`${what} cannot be read (${detail})`);
    this.name = "SnapshotReadError";
  }
}

function readBytes(path: string, what: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new SnapshotReadError(what, (error as NodeJS.ErrnoException).code);
  }
}

/** The `-wal` file, which is legitimately absent (an empty log) when no writer has left one. */
function readWal(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return Buffer.alloc(0);
    throw new SnapshotReadError("the write-ahead log", code);
  }
}

/** The WAL checksum of `data` (a multiple of 8 bytes), continuing from `seed`. */
function walChecksum(
  data: Buffer,
  start: number,
  end: number,
  bigEndian: boolean,
  seed: [number, number],
): [number, number] {
  let [s0, s1] = seed;
  for (let i = start; i < end; i += 8) {
    const x0 = bigEndian ? data.readUInt32BE(i) : data.readUInt32LE(i);
    const x1 = bigEndian ? data.readUInt32BE(i + 4) : data.readUInt32LE(i + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

interface CommittedWal {
  /** Page number -> byte offset of that page's latest committed image in the WAL. */
  readonly pages: ReadonlyMap<number, number>;
  /** The database size in pages at the last commit, or 0 when nothing is committed. */
  readonly databasePages: number;
}

/**
 * The byte order and header checksum of a WAL whose header verifies, or undefined when there is no usable
 * header (too short, another magic number, or a checksum that fails).
 */
function verifiedWalHeader(wal: Buffer): { bigEndian: boolean; sums: [number, number] } | undefined {
  if (wal.length < WAL_HEADER_BYTES) return undefined;
  const magic = wal.readUInt32BE(0);
  if (magic !== WAL_MAGIC_LITTLE_ENDIAN_SUMS && magic !== WAL_MAGIC_BIG_ENDIAN_SUMS) {
    return undefined;
  }
  const bigEndian = magic === WAL_MAGIC_BIG_ENDIAN_SUMS;
  const [h0, h1] = walChecksum(wal, 0, 24, bigEndian, [0, 0]);
  if (h0 !== wal.readUInt32BE(24) || h1 !== wal.readUInt32BE(28)) return undefined;
  return { bigEndian, sums: [h0, h1] };
}

/** The committed frames of a WAL file, as SQLite's recovery would find them. */
function committedWal(wal: Buffer, pageSize: number): CommittedWal {
  const none = { pages: new Map<number, number>(), databasePages: 0 };
  // As in SQLite's recovery, the header checksum comes first: a header that
  // does not verify is not a header (the WAL is treated as empty), so only a
  // verified header can state a format version that is refused.
  const header = verifiedWalHeader(wal);
  if (header === undefined) return none;
  const { bigEndian } = header;
  if (wal.readUInt32BE(4) !== WAL_FORMAT_VERSION) {
    throw new SnapshotFormatError(
      `the write-ahead log has format version ${wal.readUInt32BE(4)}, which is not understood`,
    );
  }
  if (wal.readUInt32BE(8) !== pageSize) {
    throw new SnapshotFormatError("the write-ahead log and the database disagree about the page size");
  }
  const salt1 = wal.readUInt32BE(16);
  const salt2 = wal.readUInt32BE(20);
  const frameBytes = WAL_FRAME_HEADER_BYTES + pageSize;

  const committed = new Map<number, number>();
  let pending = new Map<number, number>();
  let databasePages = 0;
  let sums = header.sums;
  for (let frame = WAL_HEADER_BYTES; frame + frameBytes <= wal.length; frame += frameBytes) {
    if (wal.readUInt32BE(frame + 8) !== salt1 || wal.readUInt32BE(frame + 12) !== salt2) {
      break;
    }
    sums = walChecksum(wal, frame, frame + 8, bigEndian, sums);
    sums = walChecksum(wal, frame + WAL_FRAME_HEADER_BYTES, frame + frameBytes, bigEndian, sums);
    if (sums[0] !== wal.readUInt32BE(frame + 16) || sums[1] !== wal.readUInt32BE(frame + 20)) {
      break;
    }
    const page = wal.readUInt32BE(frame);
    if (page === 0) break;
    pending.set(page, frame + WAL_FRAME_HEADER_BYTES);
    const sizeAfterCommit = wal.readUInt32BE(frame + 4);
    if (sizeAfterCommit !== 0) {
      for (const [number, offset] of pending) committed.set(number, offset);
      pending = new Map();
      databasePages = sizeAfterCommit;
    }
  }
  return { pages: committed, databasePages };
}

/** The page size a valid WAL header states, or undefined when there is no usable WAL header. */
function walPageSize(wal: Buffer): number | undefined {
  if (verifiedWalHeader(wal) === undefined) return undefined;
  const size = wal.readUInt32BE(8);
  return size >= 512 && size <= 65536 && (size & (size - 1)) === 0 ? size : undefined;
}

const EMPTY_DATABASE =
  "the database file is empty and the write-ahead log holds no committed first page (a store that has not been initialised yet)";

/** The database as of the last committed transaction, from the two files' bytes. */
export function committedImage(database: Buffer, wal: Buffer): Buffer {
  if (database.length === 0) {
    // A WAL-mode database whose first committed pages have not been
    // checkpointed yet can have an empty main file: everything, including the
    // header page, is in the WAL. Rebuild from it only when it commits page 1.
    const size = walPageSize(wal);
    if (size === undefined) throw new SnapshotFormatError(EMPTY_DATABASE);
    const log = committedWal(wal, size);
    if (!log.pages.has(1)) throw new SnapshotFormatError(EMPTY_DATABASE);
    const image = overlay(Buffer.alloc(0), wal, size, log);
    if (image.toString("latin1", 0, SQLITE_MAGIC.length) !== SQLITE_MAGIC) {
      throw new SnapshotFormatError("not a SQLite database file");
    }
    return image;
  }
  if (database.length < 100 || database.toString("latin1", 0, SQLITE_MAGIC.length) !== SQLITE_MAGIC) {
    throw new SnapshotFormatError("not a SQLite database file");
  }
  const rawPageSize = database.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) {
    throw new SnapshotFormatError("the database header states an invalid page size");
  }
  return overlay(database, wal, pageSize, committedWal(wal, pageSize));
}

/**
 * Refuses a committed size that the files cannot back, before an image of that size is allocated. Every page
 * of the database is either in the database file or was written to the log, so a size that needs pages from
 * neither (a damaged commit frame, or a database file cut short) cannot be rebuilt; the missing pages would
 * otherwise read as zeros. This also bounds the image by the bytes actually read.
 */
function requireEveryPage(
  pageCount: number,
  filePages: number,
  logged: ReadonlyMap<number, number>,
  pageSize: number,
): void {
  if (pageCount === 0) {
    throw new SnapshotFormatError("the database file does not hold a complete first page");
  }
  const lockBytePage = Math.floor(LOCK_BYTE_OFFSET / pageSize) + 1;
  // One more than the logged pages, for the lock-byte page, which is in neither file.
  const unaccounted = () =>
    new SnapshotFormatError(
      `the database is committed at ${pageCount} pages but its files hold only ${filePages} pages and ${logged.size} logged pages`,
    );
  if (pageCount - filePages > logged.size + 1) throw unaccounted();
  for (let page = filePages + 1; page <= pageCount; page++) {
    if (page !== lockBytePage && !logged.has(page)) throw unaccounted();
  }
}

/** The database file overlaid with the committed WAL pages, as a stand-alone database image. */
function overlay(database: Buffer, wal: Buffer, pageSize: number, log: CommittedWal): Buffer {
  const filePages = Math.floor(database.length / pageSize);
  const pageCount = log.databasePages !== 0 ? log.databasePages : filePages;
  requireEveryPage(pageCount, filePages, log.pages, pageSize);
  const image = Buffer.alloc(pageCount * pageSize);
  database.copy(image, 0, 0, Math.min(database.length, image.length));
  for (const [page, offset] of log.pages) {
    if (page > pageCount) continue;
    wal.copy(image, (page - 1) * pageSize, offset, offset + pageSize);
  }
  // The copy is opened as an ordinary in-memory database: not in WAL mode, with
  // a database size and change counter that agree with the pages it holds.
  image[18] = 1;
  image[19] = 1;
  image.writeUInt32BE(pageCount, 28);
  image.writeUInt32BE(image.readUInt32BE(24), 92);
  return image;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The committed bytes of the database at `path` (including what only its
 * `-wal` file holds), read without writing, locking or creating anything.
 */
export function readCommittedImage(path: string): Buffer {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    const walBefore = readWal(`${path}-wal`);
    const database = readBytes(path, "the database file");
    const walAfter = readWal(`${path}-wal`);
    const databaseAfter = readBytes(path, "the database file");
    if (walBefore.equals(walAfter) && database.equals(databaseAfter)) {
      try {
        return committedImage(database, walBefore);
      } catch (error) {
        // Damaged bytes must never surface as a bare RangeError: every refusal is a SnapshotError.
        if (error instanceof SnapshotError) throw error;
        throw new SnapshotFormatError(
          `the database could not be rebuilt from its files (${error instanceof Error ? error.name : "unknown error"})`,
        );
      }
    }
    sleep(RETRY_DELAY_MS * (attempt + 1));
  }
  throw new SnapshotBusyError(path);
}

/** A private, read-only, in-memory copy of the database's committed state. */
export function openSnapshot(path: string): Database {
  const image = readCommittedImage(path);
  try {
    return Database.deserialize(image, { readonly: true });
  } catch (error) {
    throw new SnapshotFormatError(
      `the database could not be opened: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
