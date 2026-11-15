import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { canonicalJson, digestJson } from "@assay/records";
import { repositoryContaining } from "@assay/store";
import { ExportDestinationError } from "./errors";
import type { EvidenceBundle, ExportDestination } from "./types";

type LocalDestination = Extract<ExportDestination, { kind: "local" }>;

/**
 * The bundle as the text a file holds: its canonical content, indented. The same bundle is always the
 * same bytes (keys sorted, no clock, no generated ids).
 */
export function serializeBundle(bundle: EvidenceBundle): string {
  return `${JSON.stringify(JSON.parse(canonicalJson(bundle)), null, 2)}\n`;
}

/** The digest of the bundle's canonical content. */
export const bundleDigest = (bundle: EvidenceBundle): string => digestJson(bundle);

/**
 * Judges a local destination before anything is read: an absolute path, not inside a git repository or
 * memory directory (the store's rule for where evidence may live, here unless the person chose
 * otherwise), not an existing file unless overwriting. Returns the path to write.
 */
export function checkLocalDestination(destination: LocalDestination): string {
  if (!isAbsolute(destination.path)) {
    throw new ExportDestinationError(destination.path, "give an absolute path");
  }
  const path = resolve(destination.path);
  if (destination.allowInsideRepository !== true) {
    const inside = repositoryContaining(path);
    if (inside !== undefined) {
      throw new ExportDestinationError(
        path,
        `it is inside ${inside}, a repository or memory directory, where evidence could be committed or pushed by accident; choose a path outside every repository`,
      );
    }
  }
  if (existsSync(path) && destination.overwrite !== true) {
    throw new ExportDestinationError(
      path,
      "a file is already there; choose another path or allow overwriting",
    );
  }
  return path;
}

/** Writes `length` bytes of `bytes` from `offset`; returns how many were written, which may be fewer. */
export type WriteBytes = (fd: number, bytes: Uint8Array, offset: number, length: number) => number;

/**
 * Writes all of `bytes` to `fd`, repeating after a short write until every byte is down. A write that
 * makes no progress (reports zero bytes) cannot complete, so it fails rather than loop. Not part of
 * the package's public surface; `write` is a parameter so a short write can be tested directly.
 */
export function writeAll(
  fd: number,
  bytes: Uint8Array,
  write: WriteBytes = (target, data, offset, length) => writeSync(target, data, offset, length),
): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = write(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) {
      throw new Error(
        `the bundle could not be written completely (${offset} of ${bytes.length} bytes written)`,
      );
    }
    offset += written;
  }
}

/**
 * Writes the text to `path`, owner-only, through a temporary file in the same directory, so a reader
 * never sees half a bundle and a failure leaves no file at `path`. Without `overwrite` a file that
 * appeared since the check is not replaced.
 */
export function writeLocal(path: string, text: string, overwrite: boolean, write?: WriteBytes): number {
  const directory = dirname(path);
  const missing: string[] = [];
  for (let d = directory; !existsSync(d); d = dirname(d)) missing.push(d);
  for (const d of missing.reverse()) {
    mkdirSync(d, { mode: 0o700 });
    chmodSync(d, 0o700);
  }
  const temporary = join(
    directory,
    `.${basename(path)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  const bytes = new TextEncoder().encode(text);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeAll(fd, bytes, write);
  } catch (error) {
    closeSync(fd);
    unlinkSync(temporary);
    throw error;
  }
  closeSync(fd);
  try {
    if (overwrite) {
      renameSync(temporary, path);
    } else {
      try {
        linkSync(temporary, path);
      } catch (error) {
        if ((error as { code?: unknown }).code === "EEXIST") {
          throw new ExportDestinationError(path, "a file appeared there while the bundle was being built");
        }
        throw error;
      }
      unlinkSync(temporary);
    }
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // already gone
    }
    throw error;
  }
  return bytes.length;
}
