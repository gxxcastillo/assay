import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ArtifactAvailability, ArtifactRecord, RecordId } from "@assay/records";

type Custody = ArtifactRecord["custody"];
type Digest = ArtifactRecord["contentDigest"];

/** A locator that does not name a file inside the allowed root. */
export class ArtifactLocatorError extends Error {
  constructor(locator: string, root: string) {
    super(`locator ${JSON.stringify(locator)} does not name a file inside ${root}`);
    this.name = "ArtifactLocatorError";
  }
}

export interface VerifyOptions {
  /**
   * The directory locators are relative to. A locator that resolves outside it (through `..` or an
   * absolute path elsewhere) is refused, and so is one that reaches outside through a symbolic link,
   * so a crafted record cannot point verification at other files. A link that stays inside the root
   * is followed. Containment is judged on the fully resolved path, and that resolved path is the one
   * opened (without following a link at its last component), so a link that is created or retargeted
   * after the check is not followed to the file. The check and the open are still two steps: another
   * process that can rewrite the directories inside the root between them (for example by replacing
   * a directory with a link) can still redirect the read. This guards against a crafted record, not
   * against a hostile writer to the root.
   */
  readonly root: string;
}

export interface ArtifactSpec extends VerifyOptions {
  readonly project: string;
  /** What the artifact belongs to, usually the run it came from. */
  readonly scope: string;
  /** Location-independent name inside the scope; with the scope it is the artifact's identity. */
  readonly name: string;
  /** Where the bytes are, relative to `root`. Stored in the record as given. */
  readonly locator: string;
  /** `referenced` (the default) when the bytes stay where the project keeps them; `captured` when the locator names an Assay-held copy. */
  readonly custody?: Custody;
  readonly mediaType?: string;
  readonly source?: RecordId<"source">;
}

/**
 * The outcome of checking an artifact record against the bytes now at its locator. It is produced on
 * use and is never stored on the record: the record stays immutable evidence.
 *
 * - `captured` / `referenced`: the bytes are there and match the recorded digest and size; the name
 *   says who holds them.
 * - `changed`: something is there but it is not the recorded content. `observed` is the artifact
 *   record for those bytes at the same key; storing it makes a new, conflicting version and never
 *   stands in for the original.
 * - `missing`: nothing is at the locator.
 * - `unverifiable`: something may be there but could not be checked (permission denied, not a
 *   regular file, unreadable, locator outside the root).
 */
export type Verification =
  | {
      readonly availability: Extract<ArtifactAvailability, "captured" | "referenced">;
      readonly record: ArtifactRecord;
    }
  | {
      readonly availability: "changed";
      readonly record: ArtifactRecord;
      readonly observed: ArtifactRecord;
      readonly reason: string;
    }
  | {
      readonly availability: "missing" | "unverifiable";
      readonly record: ArtifactRecord;
      readonly reason: string;
    };

const isInside = (base: string, target: string): boolean => {
  const rel = relative(base, target);
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};

type Located = { readonly path: string } | { readonly outside: string } | { readonly missing: true };

/**
 * Resolves a locator to the real file under the root: the returned path has no links left in it and
 * is the one to open. Reports `outside` when the locator, as text or after following links, leaves
 * the root. When nothing exists at the locator it reports `missing` without a path to read; the
 * nearest existing ancestor is still resolved first, so a link that points elsewhere is never
 * reported as merely "missing". Throws a filesystem error when the root itself cannot be resolved.
 */
async function locate(root: string, locator: string): Promise<Located> {
  const base = resolve(root);
  const target = resolve(base, locator);
  if (!isInside(base, target)) return { outside: "the locator is outside the allowed root" };
  const realBase = await realpath(base);
  let probe = target;
  for (;;) {
    try {
      const real = await realpath(probe);
      if (real !== realBase && !isInside(realBase, real)) {
        return { outside: "the locator resolves through a link to outside the allowed root" };
      }
      return probe === target ? { path: real } : { missing: true };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || probe === base) throw error;
      probe = dirname(probe);
    }
  }
}

/** A failure to look at the bytes, sorted into the two availability states it can mean. */
class Unreadable extends Error {
  readonly availability: "missing" | "unverifiable";

  constructor(availability: "missing" | "unverifiable", reason: string) {
    super(reason);
    this.availability = availability;
  }
}

function classify(error: unknown): Unreadable {
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT" || code === "ENOTDIR") return new Unreadable("missing", "no file at the locator");
  if (code === "EACCES" || code === "EPERM") return new Unreadable("unverifiable", "permission denied");
  return new Unreadable("unverifiable", `could not be read${typeof code === "string" ? ` (${code})` : ""}`);
}

/** Hashes the file at a path that `locate` resolved, through one open handle. */
async function fingerprint(path: string): Promise<{ contentDigest: Digest; size: number }> {
  try {
    // The path has no links left in it, so refusing one at the last component only fires if it was swapped in since.
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile())
        throw new Unreadable("unverifiable", "the locator is not a regular file");
      const hash = createHash("sha256");
      let size = 0;
      // Read in a loop rather than through `createReadStream`, which in Bun keeps one descriptor open per call.
      const buffer = new Uint8Array(1 << 16);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
        size += bytesRead;
      }
      return { contentDigest: `sha256:${hash.digest("hex")}`, size };
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw error instanceof Unreadable ? error : classify(error);
  }
}

/**
 * Builds the artifact record for a file by reading it: size and SHA-256 digest. Throws an
 * `ArtifactLocatorError` for a locator outside the root, and the filesystem error if the file
 * cannot be read.
 */
export async function referenceFile(spec: ArtifactSpec): Promise<ArtifactRecord> {
  const { contentDigest, size } = await (async () => {
    const located = await locate(spec.root, spec.locator);
    if ("outside" in located) throw new ArtifactLocatorError(spec.locator, spec.root);
    if ("missing" in located) throw classify({ code: "ENOENT" });
    return fingerprint(located.path);
  })().catch((error: unknown) => {
    if (error instanceof ArtifactLocatorError) throw error;
    throw error instanceof Unreadable
      ? new Error(`cannot reference ${spec.locator}: ${error.message}`)
      : error;
  });
  return {
    kind: "artifact",
    schemaVersion: 1,
    project: spec.project,
    scope: spec.scope,
    name: spec.name,
    contentDigest,
    size,
    ...(spec.mediaType === undefined ? {} : { mediaType: spec.mediaType }),
    custody: spec.custody ?? "referenced",
    locator: spec.locator,
    ...(spec.source === undefined ? {} : { source: spec.source }),
  };
}

/** Checks an artifact record against the bytes now at its locator. See `Verification`. */
export async function verifyArtifact(record: ArtifactRecord, options: VerifyOptions): Promise<Verification> {
  let found: { contentDigest: Digest; size: number };
  try {
    const located = await locate(options.root, record.locator);
    if ("outside" in located) return { availability: "unverifiable", record, reason: located.outside };
    if ("missing" in located) throw classify({ code: "ENOENT" });
    found = await fingerprint(located.path);
  } catch (error) {
    const failure = error instanceof Unreadable ? error : classify(error);
    return { availability: failure.availability, record, reason: failure.message };
  }
  if (found.contentDigest === record.contentDigest && found.size === record.size) {
    return { availability: record.custody, record };
  }
  const observed: ArtifactRecord = {
    ...Object.fromEntries(Object.entries(record).filter(([field]) => field !== "source")),
    ...found,
  } as ArtifactRecord;
  const what =
    found.size !== record.size
      ? `size is ${found.size} bytes, recorded ${record.size}`
      : "same size, different content";
  return { availability: "changed", record, observed, reason: what };
}

/**
 * Checks an artifact against each of the places its run was read from and reports the best answer:
 * the first place where the bytes are there and match; failing that, the first place where something
 * is there but changed or could not be checked; failing that, missing. With no place to look it is
 * unverifiable, because nothing was checked. One answer, never a blend: a copy that survives in one
 * place is not reported as lost because another place was cleaned up.
 */
export async function verifyAtAny(record: ArtifactRecord, roots: readonly string[]): Promise<Verification> {
  if (roots.length === 0) {
    return { availability: "unverifiable", record, reason: "no place the artifact was read from is known" };
  }
  const results: Verification[] = [];
  for (const root of roots) {
    const result = await verifyArtifact(record, { root });
    if (result.availability === "captured" || result.availability === "referenced") return result;
    results.push(result);
  }
  return results.find((r) => r.availability !== "missing") ?? (results[0] as Verification);
}
