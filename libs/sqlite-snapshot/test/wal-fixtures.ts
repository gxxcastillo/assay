/**
 * A reader and a writer of SQLite WAL files, for the snapshot reader's tests.
 * The checksum here is written out independently of the reader's, from the
 * file format's description, so a test can take a WAL that SQLite wrote, keep
 * or reorder or damage its frames, and write it back with valid checksums.
 */

import { Buffer } from "node:buffer";

const HEADER_BYTES = 32;
const FRAME_HEADER_BYTES = 24;
export const WAL_MAGIC_LITTLE = 0x377f0682;
export const WAL_MAGIC_BIG = 0x377f0683;

export interface WalFrame {
  readonly page: number;
  /** The database size in pages after this frame's transaction, or 0 when it does not commit. */
  readonly commit: number;
  readonly data: Buffer;
  /** Salts to write on this frame instead of the header's (a frame left from before a reset). */
  readonly salt?: readonly [number, number];
}

export interface ParsedWal {
  readonly pageSize: number;
  readonly salt: readonly [number, number];
  readonly frames: WalFrame[];
}

export function parseWal(wal: Buffer): ParsedWal {
  const pageSize = wal.readUInt32BE(8);
  const frameBytes = FRAME_HEADER_BYTES + pageSize;
  const frames: WalFrame[] = [];
  for (let at = HEADER_BYTES; at + frameBytes <= wal.length; at += frameBytes) {
    frames.push({
      page: wal.readUInt32BE(at),
      commit: wal.readUInt32BE(at + 4),
      data: Buffer.from(wal.subarray(at + FRAME_HEADER_BYTES, at + frameBytes)),
    });
  }
  return {
    pageSize,
    salt: [wal.readUInt32BE(16), wal.readUInt32BE(20)],
    frames,
  };
}

/** The frames split into transactions: each group ends with its commit frame. */
export function transactions(frames: readonly WalFrame[]): WalFrame[][] {
  const groups: WalFrame[][] = [];
  let open: WalFrame[] = [];
  for (const frame of frames) {
    open.push(frame);
    if (frame.commit !== 0) {
      groups.push(open);
      open = [];
    }
  }
  return groups;
}

function checksum(data: Buffer, bigEndian: boolean, seed: readonly [number, number]): [number, number] {
  let [s0, s1] = seed;
  for (let i = 0; i < data.length; i += 8) {
    const a = bigEndian ? data.readUInt32BE(i) : data.readUInt32LE(i);
    const b = bigEndian ? data.readUInt32BE(i + 4) : data.readUInt32LE(i + 4);
    s0 = (s0 + a + s1) >>> 0;
    s1 = (s1 + b + s0) >>> 0;
  }
  return [s0, s1];
}

export interface WalSpec {
  readonly pageSize: number;
  readonly frames: readonly WalFrame[];
  readonly salt?: readonly [number, number];
  /** Sum the words as big-endian and write the matching magic number (default little-endian). */
  readonly bigEndian?: boolean;
  /** The page size to state in the header, when it should differ from the frames'. */
  readonly statedPageSize?: number;
  /** The format version to state in the header (default 3007000, the only one SQLite writes). */
  readonly formatVersion?: number;
}

/** A WAL file with valid checksums for exactly these frames. */
export function buildWal(spec: WalSpec): Buffer {
  const bigEndian = spec.bigEndian ?? false;
  const salt = spec.salt ?? [0x1234, 0x5678];
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32BE(bigEndian ? WAL_MAGIC_BIG : WAL_MAGIC_LITTLE, 0);
  header.writeUInt32BE(spec.formatVersion ?? 3007000, 4);
  header.writeUInt32BE(spec.statedPageSize ?? spec.pageSize, 8);
  header.writeUInt32BE(0, 12);
  header.writeUInt32BE(salt[0], 16);
  header.writeUInt32BE(salt[1], 20);
  let sums = checksum(header.subarray(0, 24), bigEndian, [0, 0]);
  header.writeUInt32BE(sums[0], 24);
  header.writeUInt32BE(sums[1], 28);
  const parts: Buffer[] = [header];
  for (const frame of spec.frames) {
    const head = Buffer.alloc(FRAME_HEADER_BYTES);
    head.writeUInt32BE(frame.page, 0);
    head.writeUInt32BE(frame.commit, 4);
    const own = frame.salt ?? salt;
    head.writeUInt32BE(own[0], 8);
    head.writeUInt32BE(own[1], 12);
    sums = checksum(head.subarray(0, 8), bigEndian, sums);
    sums = checksum(frame.data, bigEndian, sums);
    head.writeUInt32BE(sums[0], 16);
    head.writeUInt32BE(sums[1], 20);
    parts.push(head, frame.data);
  }
  return Buffer.concat(parts);
}
