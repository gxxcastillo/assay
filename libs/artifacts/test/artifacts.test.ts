import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareEvidence, identityKey, recordId } from "@assay/records";
import {
  ArtifactLocatorError,
  ArtifactReadError,
  readArtifact,
  referenceFile,
  verifyArtifact,
  verifyAtAny,
  verifyWhere,
} from "../src/index";
import type { ArtifactSpec } from "../src/index";

const directories: string[] = [];
const pipes: string[] = [];
afterEach(() => {
  // A reader left blocked on a pipe by a failing test is released while the pipe still exists.
  for (const pipe of pipes.splice(0)) {
    try {
      closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // no reader is waiting
    }
  }
  for (const directory of directories.splice(0)) {
    try {
      chmodSync(join(directory, "locked"), 0o700);
    } catch {
      // not made in this test
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

function workspace(): string {
  const directory = mkdtempSync(join(tmpdir(), "assay-artifacts-"));
  directories.push(directory);
  return directory;
}

const spec = (root: string, locator: string, rest: Partial<ArtifactSpec> = {}): ArtifactSpec => ({
  project: "demo",
  scope: "run-1",
  name: "s1/response.json",
  root,
  locator,
  ...rest,
});

// Permission checks need an unprivileged user on a platform where mode bits are enforced.
const canRestrictAccess = process.platform !== "win32" && process.getuid?.() !== 0;
const whenPermissionsApply = canRestrictAccess ? test : test.skip;

describe("referencing a file", () => {
  test("records locator, size, and the SHA-256 digest of the bytes", async () => {
    const root = workspace();
    writeFileSync(join(root, "response.json"), "hello");
    const record = await referenceFile(spec(root, "response.json", { mediaType: "application/json" }));
    expect(record).toMatchObject({
      kind: "artifact",
      custody: "referenced",
      locator: "response.json",
      size: 5,
      mediaType: "application/json",
      contentDigest: "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
  });

  test("refuses a locator outside the root", async () => {
    const root = workspace();
    await expect(referenceFile(spec(root, "../elsewhere.json"))).rejects.toBeInstanceOf(ArtifactLocatorError);
    await expect(referenceFile(spec(root, "/etc/hosts"))).rejects.toBeInstanceOf(ArtifactLocatorError);
  });

  test("reports a file that cannot be found", async () => {
    await expect(referenceFile(spec(workspace(), "nothing.json"))).rejects.toThrow(/no file at the locator/);
  });
});

describe("verification on use", () => {
  async function recorded(custody: "referenced" | "captured" = "referenced") {
    const root = workspace();
    const file = join(root, "response.json");
    writeFileSync(file, "the original bytes");
    const record = await referenceFile(spec(root, "response.json", { custody }));
    return { root, file, record };
  }

  test("reports unchanged bytes as referenced or captured, by who holds them", async () => {
    const referenced = await recorded("referenced");
    expect((await verifyArtifact(referenced.record, { root: referenced.root })).availability).toBe(
      "referenced",
    );
    const captured = await recorded("captured");
    expect((await verifyArtifact(captured.record, { root: captured.root })).availability).toBe("captured");
  });

  test("reports changed bytes, for a flipped byte and for a different size", async () => {
    const { root, file, record } = await recorded();
    writeFileSync(file, "the original bytez");
    const sameSize = await verifyArtifact(record, { root });
    expect(sameSize.availability).toBe("changed");

    writeFileSync(file, "shorter");
    const resized = await verifyArtifact(record, { root });
    expect(resized.availability).toBe("changed");
    if (resized.availability !== "changed") throw new Error("expected a change");
    expect(resized.reason).toMatch(/size is 7 bytes, recorded 18/);

    // The changed bytes are new evidence at the same key; the original record is untouched.
    expect(identityKey(resized.observed)).toBe(identityKey(record));
    expect(compareEvidence(record, resized.observed)).toBe("conflict");
    expect(recordId(resized.observed)).not.toBe(recordId(record));
    expect(resized.observed.size).toBe(7);
    expect(resized.observed.locator).toBe(record.locator);
    expect(resized.record).toBe(record);
  });

  test("the verification result is not a field of the record, and a later restore is seen", async () => {
    const { root, file, record } = await recorded();
    const before = JSON.stringify(record);
    writeFileSync(file, "different");
    expect((await verifyArtifact(record, { root })).availability).toBe("changed");
    expect(JSON.stringify(record)).toBe(before);
    expect(Object.keys(record)).not.toContain("availability");

    writeFileSync(file, "the original bytes");
    expect((await verifyArtifact(record, { root })).availability).toBe("referenced");
  });

  test("reports a file that is gone, or whose directory is gone, as missing", async () => {
    const { root, file, record } = await recorded();
    rmSync(file);
    expect((await verifyArtifact(record, { root })).availability).toBe("missing");

    const moved = { ...record, locator: "gone/response.json" };
    expect((await verifyArtifact(moved, { root })).availability).toBe("missing");
  });

  whenPermissionsApply("reports an unreadable file as unverifiable, not missing", async () => {
    const { root, file, record } = await recorded();
    chmodSync(file, 0o000);
    const result = await verifyArtifact(record, { root });
    expect(result.availability).toBe("unverifiable");
    if (result.availability !== "unverifiable") throw new Error("expected unverifiable");
    expect(result.reason).toBe("permission denied");
  });

  whenPermissionsApply("reports a file in an unreadable directory as unverifiable", async () => {
    const root = workspace();
    mkdirSync(join(root, "locked"));
    writeFileSync(join(root, "locked", "response.json"), "bytes");
    const record = await referenceFile(spec(root, "locked/response.json"));
    chmodSync(join(root, "locked"), 0o000);
    expect((await verifyArtifact(record, { root })).availability).toBe("unverifiable");
  });

  test("reports a directory in place of the file as unverifiable", async () => {
    const { root, file, record } = await recorded();
    rmSync(file);
    mkdirSync(file);
    expect((await verifyArtifact(record, { root })).availability).toBe("unverifiable");
  });

  // Opening a pipe that nothing writes to would block, so the timeout is the assertion that it does not.
  test.skipIf(process.platform === "win32")(
    "refuses a pipe in place of the file without waiting for a writer",
    async () => {
      const { root, file, record } = await recorded();
      rmSync(file);
      expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0);
      pipes.push(file);

      expect(await verifyArtifact(record, { root })).toMatchObject({
        availability: "unverifiable",
        reason: "the locator is not a regular file",
      });
      await expect(readArtifact(record, { root })).rejects.toBeInstanceOf(ArtifactReadError);
      await expect(referenceFile(spec(root, "response.json"))).rejects.toThrow(/not a regular file/);
    },
    5000,
  );

  test("refuses to look outside the root, even for a record that says to", async () => {
    const { root, record } = await recorded();
    const outside = workspace();
    writeFileSync(join(outside, "secret.txt"), "not yours");
    const result = await verifyArtifact(
      { ...record, locator: `../${outside.split("/").pop()}/secret.txt` },
      { root },
    );
    expect(result.availability).toBe("unverifiable");
    expect(
      (await verifyArtifact({ ...record, locator: join(outside, "secret.txt") }, { root })).availability,
    ).toBe("unverifiable");
  });

  test("does not follow a link out of the root, even to bytes that match the record", async () => {
    const { root, record } = await recorded();
    const outside = workspace();
    writeFileSync(join(outside, "same.json"), "the original bytes");
    mkdirSync(join(outside, "dir"));
    writeFileSync(join(outside, "dir", "same.json"), "the original bytes");
    symlinkSync(join(outside, "same.json"), join(root, "file-link.json"));
    symlinkSync(join(outside, "dir"), join(root, "dir-link"));
    symlinkSync(join(outside, "gone.json"), join(root, "dangling-link.json"));
    for (const locator of ["file-link.json", "dir-link/same.json", "dir-link/absent.json"]) {
      const result = await verifyArtifact({ ...record, locator }, { root });
      expect(result.availability).toBe("unverifiable");
      expect("reason" in result && result.reason).toContain("outside");
    }
    expect((await verifyArtifact({ ...record, locator: "dangling-link.json" }, { root })).availability).toBe(
      "missing",
    );
    await expect(referenceFile(spec(root, "file-link.json"))).rejects.toBeInstanceOf(ArtifactLocatorError);
  });

  test("follows a link that stays inside the root", async () => {
    const { root, record } = await recorded();
    symlinkSync(join(root, "response.json"), join(root, "alias.json"));
    const result = await verifyArtifact({ ...record, locator: "alias.json" }, { root });
    expect(result.availability).toBe("referenced");
  });

  test("finds the same content at another location under the root", async () => {
    const { root, record } = await recorded();
    mkdirSync(join(root, "copy"));
    writeFileSync(join(root, "copy", "response.json"), "the original bytes");
    const copy = { ...record, locator: "copy/response.json" };
    expect((await verifyArtifact(copy, { root })).availability).toBe("referenced");
    expect(recordId(copy)).toBe(recordId(record));
  });
});

describe("verifying against every place a run was read from", () => {
  async function recorded(root: string): Promise<Awaited<ReturnType<typeof referenceFile>>> {
    writeFileSync(join(root, "response.json"), "hello");
    return referenceFile(spec(root, "response.json"));
  }

  test("is satisfied by any place that still holds the recorded bytes", async () => {
    const first = workspace();
    const second = workspace();
    const record = await recorded(first);
    writeFileSync(join(second, "response.json"), "hello");
    rmSync(join(first, "response.json"));
    expect((await verifyAtAny(record, [first, second])).availability).toBe("referenced");
  });

  test("reports changed in preference to missing, and missing only when nothing is anywhere", async () => {
    const first = workspace();
    const second = workspace();
    const record = await recorded(first);
    rmSync(join(first, "response.json"));
    expect((await verifyAtAny(record, [first, second])).availability).toBe("missing");
    writeFileSync(join(second, "response.json"), "edited");
    expect((await verifyAtAny(record, [first, second])).availability).toBe("changed");
  });

  test("is unverifiable when no place is known, because nothing was checked", async () => {
    const record = await recorded(workspace());
    expect((await verifyAtAny(record, [])).availability).toBe("unverifiable");
  });
});

// The bytes are read in fixed-size chunks through one handle that is always closed. These cases are
// the ones a chunked read can get wrong: a file that spans several chunks, one that ends exactly on a
// chunk boundary, and one with no bytes; and the descriptor must not outlive the call.
describe("reading the bytes", () => {
  const CHUNK = 64 * 1024;

  /** Deterministic bytes that differ from chunk to chunk, so a skipped or repeated chunk changes the digest. */
  const bytesOf = (length: number): Buffer => {
    const bytes = Buffer.alloc(length);
    for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + (i >> 8) * 7 + (i >> 16)) & 0xff;
    return bytes;
  };
  const digestOf = (bytes: Uint8Array): `sha256:${string}` =>
    `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

  const lengths: [string, number][] = [
    ["spans several chunks", 3 * CHUNK + 17],
    ["is exactly one chunk", CHUNK],
    ["is an exact multiple of the chunk", 2 * CHUNK],
    ["is one byte past a chunk", CHUNK + 1],
    ["is one byte short of a chunk", CHUNK - 1],
    ["is empty", 0],
  ];

  for (const [name, length] of lengths) {
    test(`records and verifies the digest and size of a file that ${name}`, async () => {
      const root = workspace();
      const bytes = bytesOf(length);
      writeFileSync(join(root, "big.bin"), bytes);

      const record = await referenceFile(spec(root, "big.bin"));
      expect(record.size).toBe(length);
      expect(record.contentDigest).toBe(digestOf(bytes));
      expect((await verifyArtifact(record, { root })).availability).toBe("referenced");
    });
  }

  test("sees a change in the last byte of a file longer than a chunk", async () => {
    const root = workspace();
    const bytes = bytesOf(2 * CHUNK + 5);
    writeFileSync(join(root, "big.bin"), bytes);
    const record = await referenceFile(spec(root, "big.bin"));

    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(join(root, "big.bin"), bytes);
    const result = await verifyArtifact(record, { root });
    expect(result.availability).toBe("changed");
    if (result.availability !== "changed") throw new Error("expected a change");
    expect(result.observed.size).toBe(bytes.length);
    expect(result.observed.contentDigest).toBe(digestOf(bytes));
  });

  test("keeps the availability of a path that is not a readable file", async () => {
    const root = workspace();
    writeFileSync(join(root, "a.bin"), bytesOf(CHUNK + 3));
    const record = await referenceFile(spec(root, "a.bin"));
    const gone = await verifyArtifact({ ...record, locator: "nothing.bin" }, { root });
    expect(gone).toMatchObject({ availability: "missing", reason: "no file at the locator" });

    mkdirSync(join(root, "dir.bin"));
    const directory = await verifyArtifact({ ...record, locator: "dir.bin" }, { root });
    expect(directory).toMatchObject({
      availability: "unverifiable",
      reason: "the locator is not a regular file",
    });
    await expect(referenceFile(spec(root, "dir.bin"))).rejects.toThrow(/not a regular file/);
  });

  whenPermissionsApply("keeps permission denied on a large file unverifiable", async () => {
    const root = workspace();
    writeFileSync(join(root, "big.bin"), bytesOf(2 * CHUNK));
    const record = await referenceFile(spec(root, "big.bin"));
    chmodSync(join(root, "big.bin"), 0o000);
    expect(await verifyArtifact(record, { root })).toMatchObject({
      availability: "unverifiable",
      reason: "permission denied",
    });
  });

  // Descriptors are counted through /dev/fd, which lists them on macOS and Linux. Where it does not,
  // or where an open file does not show up in it, there is nothing to measure and the check is skipped.
  const openDescriptors = (): number | undefined => {
    try {
      return readdirSync("/dev/fd").length;
    } catch {
      return undefined;
    }
  };
  const descriptorsAreMeasurable = (() => {
    const before = openDescriptors();
    if (before === undefined) return false;
    const fd = openSync(import.meta.path, "r");
    const during = openDescriptors();
    closeSync(fd);
    return during === before + 1 && openDescriptors() === before;
  })();
  const whenMeasurable = descriptorsAreMeasurable ? test : test.skip;

  whenMeasurable("leaves no descriptor open after many verifications, however they end", async () => {
    const root = workspace();
    writeFileSync(join(root, "big.bin"), bytesOf(CHUNK + 1));
    mkdirSync(join(root, "dir.bin"));
    const record = await referenceFile(spec(root, "big.bin"));
    const changed = { ...record, size: record.size + 1 };
    const directory = { ...record, locator: "dir.bin" };

    const before = openDescriptors() ?? 0;
    for (let i = 0; i < 100; i += 1) {
      await verifyArtifact(record, { root });
      await verifyArtifact(changed, { root });
      await verifyArtifact(directory, { root });
    }
    const after = openDescriptors() ?? 0;
    // One leaked descriptor per call would add 300; allow for incidental runtime descriptors.
    expect(after - before).toBeLessThan(10);
  });
});

describe("reading verified bytes", () => {
  async function recorded(root: string, content: string | Uint8Array) {
    writeFileSync(join(root, "response.json"), content);
    return referenceFile(spec(root, "response.json"));
  }

  test("returns exactly the bytes the record describes", async () => {
    const root = workspace();
    const record = await recorded(root, "héllo\n");
    expect(new TextDecoder().decode(await readArtifact(record, { root }))).toBe("héllo\n");
    const long = new Uint8Array(200_000).map((_, i) => i % 251);
    const big = await recorded(root, long);
    expect(await readArtifact(big, { root })).toEqual(long);
    const empty = await recorded(root, "");
    expect((await readArtifact(empty, { root })).byteLength).toBe(0);
  });

  test("refuses bytes that changed, are gone, or cannot be checked, saying which", async () => {
    const root = workspace();
    const record = await recorded(root, "hello");
    writeFileSync(join(root, "response.json"), "jello");
    const changed = await readArtifact(record, { root }).catch((e: unknown) => e);
    expect(changed).toBeInstanceOf(ArtifactReadError);
    expect(changed).toMatchObject({ availability: "changed", artifact: "run-1/s1/response.json" });
    expect((changed as Error).message).toContain("same size, different content");

    writeFileSync(join(root, "response.json"), "longer than before");
    expect(await readArtifact(record, { root }).catch((e: unknown) => e)).toMatchObject({
      availability: "changed",
    });

    rmSync(join(root, "response.json"));
    expect(await readArtifact(record, { root }).catch((e: unknown) => e)).toMatchObject({
      availability: "missing",
    });

    mkdirSync(join(root, "response.json"));
    expect(await readArtifact(record, { root }).catch((e: unknown) => e)).toMatchObject({
      availability: "unverifiable",
    });
    expect(
      await readArtifact({ ...record, locator: "../outside" }, { root }).catch((e: unknown) => e),
    ).toMatchObject({ availability: "unverifiable" });
  });
});

describe("verifying where the bytes were found", () => {
  test("names the place that held them, and none when no place did", async () => {
    const first = workspace();
    const second = workspace();
    writeFileSync(join(first, "response.json"), "hello");
    const record = await referenceFile(spec(first, "response.json"));
    writeFileSync(join(second, "response.json"), "hello");
    rmSync(join(first, "response.json"));

    const found = await verifyWhere(record, [first, second]);
    expect(found.verification.availability).toBe("referenced");
    expect(found.root).toBe(second);

    rmSync(join(second, "response.json"));
    const gone = await verifyWhere(record, [first, second]);
    expect(gone.verification.availability).toBe("missing");
    expect(gone.root).toBeUndefined();
  });
});
