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
  /**
   * `referenced` (the default) when the bytes stay where the project keeps them; `captured` when the
   * locator names a copy Assay holds in its copy area (`<store file>.captured`). `captured` is a claim
   * the bytes are in that area: Assay verifies a captured artifact there and nowhere else, so one
   * declared `captured` without Assay having placed the bytes there reads `missing`, whatever the
   * project's own files hold. No operation of this build places a copy.
   */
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

/**
 * Hashes the file at a path that `locate` resolved, through one open handle. With `collect`, the
 * bytes read are returned too, so a caller can use exactly the bytes that were hashed.
 */
async function fingerprint(
  path: string,
  collect = false,
): Promise<{ contentDigest: Digest; size: number; bytes?: Uint8Array }> {
  try {
    // The path has no links left in it, so refusing one at the last component only fires if it was swapped in since.
    // Without O_NONBLOCK, opening a pipe that nothing writes to waits for a writer before it can be refused.
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile())
        throw new Unreadable("unverifiable", "the locator is not a regular file");
      const hash = createHash("sha256");
      const chunks: Uint8Array[] = [];
      let size = 0;
      // Read in a loop rather than through `createReadStream`, which in Bun keeps one descriptor open per call.
      const buffer = new Uint8Array(1 << 16);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
        if (collect) chunks.push(buffer.slice(0, bytesRead));
        size += bytesRead;
      }
      const contentDigest: Digest = `sha256:${hash.digest("hex")}`;
      if (!collect) return { contentDigest, size };
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return { contentDigest, size, bytes };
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

/**
 * Checks an artifact record against the bytes now at its locator, under `options.root`. See
 * `Verification`. The caller chooses the root: for a `captured` artifact it is Assay's copy area, the
 * only place such an artifact is looked for, so a captured artifact whose bytes Assay never placed
 * there is `missing`; for a `referenced` one it is where the project keeps its files.
 */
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

/** An artifact could not be read as the bytes its record describes. `availability` says why. */
export class ArtifactReadError extends Error {
  readonly availability: "changed" | "missing" | "unverifiable";
  readonly artifact: string;

  constructor(record: ArtifactRecord, availability: "changed" | "missing" | "unverifiable", reason: string) {
    super(`artifact ${record.scope}/${record.name} is ${availability}: ${reason}`);
    this.name = "ArtifactReadError";
    this.availability = availability;
    this.artifact = `${record.scope}/${record.name}`;
  }
}

/**
 * Reads an artifact's bytes from under `options.root` and returns them only when they are the bytes
 * the record describes: the digest and size are computed over the very bytes returned, so a file
 * that changed after an earlier verification is refused here, never read as if it had not. Throws an
 * `ArtifactReadError` for changed, missing, and unverifiable bytes.
 */
export async function readArtifact(record: ArtifactRecord, options: VerifyOptions): Promise<Uint8Array> {
  let found: { contentDigest: Digest; size: number; bytes?: Uint8Array };
  try {
    const located = await locate(options.root, record.locator);
    if ("outside" in located) throw new ArtifactReadError(record, "unverifiable", located.outside);
    if ("missing" in located) throw classify({ code: "ENOENT" });
    found = await fingerprint(located.path, true);
  } catch (error) {
    if (error instanceof ArtifactReadError) throw error;
    const failure = error instanceof Unreadable ? error : classify(error);
    throw new ArtifactReadError(record, failure.availability, failure.message);
  }
  if (
    found.contentDigest !== record.contentDigest ||
    found.size !== record.size ||
    found.bytes === undefined
  ) {
    throw new ArtifactReadError(
      record,
      "changed",
      found.size !== record.size
        ? `size is ${found.size} bytes, recorded ${record.size}`
        : "same size, different content",
    );
  }
  return found.bytes;
}

/** The result of `verifyWhere`: the verification, and the root that held the verified bytes when one did. */
export interface VerifiedAt {
  readonly verification: Verification;
  /** The place the bytes were found and matched; absent when no place held them. */
  readonly root?: string;
}

/**
 * Checks an artifact against each of the places its run was read from and reports the best answer
 * together with the place that satisfied it. The rule for the answer is that of `verifyAtAny`.
 */
export async function verifyWhere(record: ArtifactRecord, roots: readonly string[]): Promise<VerifiedAt> {
  if (roots.length === 0) {
    return {
      verification: {
        availability: "unverifiable",
        record,
        reason: "no place the artifact was read from is known",
      },
    };
  }
  const results: Verification[] = [];
  for (const root of roots) {
    const result = await verifyArtifact(record, { root });
    if (result.availability === "captured" || result.availability === "referenced") {
      return { verification: result, root };
    }
    results.push(result);
  }
  return { verification: results.find((r) => r.availability !== "missing") ?? (results[0] as Verification) };
}

/**
 * Checks an artifact against each of the places its run was read from and reports the best answer:
 * the first place where the bytes are there and match; failing that, the first place where something
 * is there but changed or could not be checked; failing that, missing. With no place to look it is
 * unverifiable, because nothing was checked. One answer, never a blend: a copy that survives in one
 * place is not reported as lost because another place was cleaned up.
 */
export async function verifyAtAny(record: ArtifactRecord, roots: readonly string[]): Promise<Verification> {
  return (await verifyWhere(record, roots)).verification;
}
