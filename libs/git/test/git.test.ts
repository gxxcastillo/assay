// The Git mechanics against the contract they exist for: the state of a chosen set of files, and what a
// commit holds of them, read from a repository the caller names. Repositories and file names are invented.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitStateError, openGitObjects, readFileState, repositoryRoot } from "../src/index";
import { type TempRepo, sha256Supported, tempRepo } from "./repo";

const FILES = ["src/a.txt", "data/b.txt"];
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

let repo: TempRepo;
beforeEach(() => {
  repo = tempRepo();
  repo.write("src/a.txt", "alpha\n");
  repo.write("data/b.txt", "bravo\n");
  repo.write("other.txt", "charlie\n");
});
afterEach(() => repo.remove());

describe("readFileState", () => {
  test("reports the commit, a clean state, and the bare SHA-256 of each file", () => {
    const commit = repo.commit("first");
    const state = readFileState(repo.path, FILES);
    expect(state.commit).toBe(commit);
    expect(state.dirty).toBe(false);
    expect(state.changedPaths).toEqual([]);
    expect(Object.keys(state.files)).toEqual(["data/b.txt", "src/a.txt"]);
    expect(state.files["src/a.txt"]).toBe(sha256("alpha\n"));
    expect(state.files["data/b.txt"]).toBe(sha256("bravo\n"));
  });

  test("a modified file is dirty and named; the commit does not move but the digest does", () => {
    repo.commit("first");
    const clean = readFileState(repo.path, FILES);
    repo.write("data/b.txt", "bravo 2\n");
    const dirty = readFileState(repo.path, FILES);
    expect(dirty).toMatchObject({ dirty: true, changedPaths: ["data/b.txt"], commit: clean.commit });
    expect(dirty.files["data/b.txt"]).toBe(sha256("bravo 2\n"));
    expect(dirty.files["src/a.txt"]).toBe(clean.files["src/a.txt"]);
  });

  test("a staged change counts, a change to an unselected file does not", () => {
    repo.commit("first");
    repo.write("other.txt", "charlie 2\n");
    expect(readFileState(repo.path, FILES).dirty).toBe(false);
    repo.write("src/a.txt", "alpha 2\n");
    repo.git("add", "src/a.txt");
    expect(readFileState(repo.path, FILES)).toMatchObject({ dirty: true, changedPaths: ["src/a.txt"] });
  });

  test("an empty selection is clean however much else in the work tree changed", () => {
    const commit = repo.commit("first");
    repo.write("other.txt", "charlie 2\n");
    repo.write("src/a.txt", "alpha 2\n");
    repo.write("untracked.txt", "new\n");
    expect(readFileState(repo.path, [])).toEqual({ commit, dirty: false, changedPaths: [], files: {} });
  });

  test("a file changed both staged and in the work tree is named once; paths come back sorted", () => {
    repo.commit("first");
    repo.write("src/a.txt", "alpha 2\n");
    repo.git("add", "src/a.txt");
    repo.write("src/a.txt", "alpha 3\n");
    repo.write("data/b.txt", "bravo 2\n");
    expect(readFileState(repo.path, FILES).changedPaths).toEqual(["data/b.txt", "src/a.txt"]);
  });

  test("a selected file that is not committed yet counts", () => {
    repo.commit("first");
    repo.write("src/more.txt", "delta\n");
    expect(readFileState(repo.path, [...FILES, "src/more.txt"])).toMatchObject({
      dirty: true,
      changedPaths: ["src/more.txt"],
    });
  });

  test("an untracked file inside an untracked directory is named by its own path", () => {
    repo.commit("first");
    repo.write("fresh/one.txt", "1\n");
    repo.write("fresh/two.txt", "2\n");
    expect(readFileState(repo.path, [...FILES, "fresh/one.txt", "fresh/two.txt"]).changedPaths).toEqual([
      "fresh/one.txt",
      "fresh/two.txt",
    ]);
  });

  test("a staged rename is named by its new path only", () => {
    repo.commit("first");
    repo.git("mv", "src/a.txt", "src/renamed.txt");
    const state = readFileState(repo.path, ["src/renamed.txt"]);
    expect(state.changedPaths).toEqual(["src/renamed.txt"]);
  });

  test("a deleted file is dirty in git's eyes but never yields a state: it cannot be read", () => {
    repo.commit("first");
    unlinkSync(join(repo.path, "src/a.txt"));
    expect(() => readFileState(repo.path, FILES)).toThrow(GitStateError);
    expect(() => readFileState(repo.path, FILES)).toThrow("src/a.txt cannot be read");
  });

  test("a selected file that was never there cannot be read", () => {
    repo.commit("first");
    expect(() => readFileState(repo.path, [...FILES, "gone.txt"])).toThrow(GitStateError);
  });

  test("every read is fresh: nothing is kept between calls", () => {
    repo.commit("first");
    const before = readFileState(repo.path, FILES);
    expect(readFileState(repo.path, FILES)).toEqual(before);
    repo.write("src/a.txt", "alpha 2\n");
    const after = readFileState(repo.path, FILES);
    expect(after.dirty).toBe(true);
    expect(after.files["src/a.txt"]).toBe(sha256("alpha 2\n"));
    const second = repo.commit("second");
    expect(readFileState(repo.path, FILES)).toMatchObject({ commit: second, dirty: false });
  });

  test("refuses to say anything for a directory that is not a repository, or a repository with no commit", () => {
    const plain = mkdtempSync(join(tmpdir(), "assay-git-plain-"));
    try {
      expect(() => readFileState(plain, FILES)).toThrow(GitStateError);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    const empty = tempRepo();
    try {
      empty.write("src/a.txt", "x\n");
      empty.write("data/b.txt", "y\n");
      expect(() => readFileState(empty.path, FILES)).toThrow(GitStateError);
    } finally {
      empty.remove();
    }
  });

  test("an error names the git command and the repository, then what git said", () => {
    const plain = mkdtempSync(join(tmpdir(), "assay-git-plain-"));
    try {
      let message = "";
      try {
        readFileState(plain, FILES);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(
        new RegExp(`^git rev-parse failed in ${plain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: .+`),
      );
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  test("a repository whose ids are SHA-256 is refused, since a state records a 40-digit commit", () => {
    if (!sha256Supported()) return;
    const other = tempRepo({ objectFormat: "sha256" });
    try {
      other.write("src/a.txt", "x\n");
      other.write("data/b.txt", "y\n");
      expect(other.commit("first")).toHaveLength(64);
      expect(() => readFileState(other.path, FILES)).toThrow("not a commit id");
    } finally {
      other.remove();
    }
  });
});

// Names git would otherwise read as something else, or a shell would. Each is a file in the repository,
// selected by its name alone.
const AWKWARD = [
  "-dash.txt",
  "--output=elsewhere.txt",
  ":colon.txt",
  ":(top)magic.txt",
  ":!excluded.txt",
  "with space.txt",
  "with\nnewline.txt",
  "star*.txt",
  "[ab].txt",
  "q?.txt",
  "$(touch injected).txt",
  "semi;colon`tick`.txt",
  "dir with space/in side.txt",
];

describe("file names", () => {
  test.each(AWKWARD)("%j is only a name: clean, then modified, then read back", (name) => {
    repo.write(name, "one\n");
    repo.write("plain.txt", "plain\n");
    repo.commit("first");
    const clean = readFileState(repo.path, [name]);
    expect(clean).toMatchObject({ dirty: false, changedPaths: [] });
    expect(clean.files[name]).toBe(sha256("one\n"));
    repo.write(name, "two\n");
    const dirty = readFileState(repo.path, [name]);
    expect(dirty).toMatchObject({ dirty: true, changedPaths: [name] });
    expect(dirty.files[name]).toBe(sha256("two\n"));
    expect(existsSync(join(repo.path, "injected"))).toBe(false);
    expect(existsSync(join(repo.path, "elsewhere.txt"))).toBe(false);
  });

  test("a pattern does not match other files: only the exact name is selected", () => {
    repo.write("star*.txt", "literal\n");
    repo.write("starfish.txt", "other\n");
    repo.write("[ab].txt", "literal\n");
    repo.write("a.txt", "other\n");
    repo.commit("first");
    repo.write("starfish.txt", "other 2\n");
    repo.write("a.txt", "other 2\n");
    // Changed files the names would match as patterns are not the selected files.
    expect(readFileState(repo.path, ["star*.txt", "[ab].txt"])).toMatchObject({
      dirty: false,
      changedPaths: [],
    });
  });

  test("a name that is pathspec magic selects the file of that name, not what the magic would mean", () => {
    repo.write(":(top)m.txt", "magic\n");
    repo.write("m.txt", "plain\n");
    repo.commit("first");
    repo.write("m.txt", "plain 2\n");
    expect(readFileState(repo.path, [":(top)m.txt"])).toMatchObject({ dirty: false, changedPaths: [] });
    repo.write(":(top)m.txt", "magic 2\n");
    expect(readFileState(repo.path, [":(top)m.txt"])).toMatchObject({
      dirty: true,
      changedPaths: [":(top)m.txt"],
    });
  });

  test("the object lookups take the same names as names", () => {
    for (const name of AWKWARD) repo.write(name, `content of ${name}\n`);
    const commit = repo.commit("first");
    const objects = openGitObjects(repo.path);
    for (const name of AWKWARD) {
      expect(objects.digest(commit, name)).toBe(sha256(`content of ${name}\n`));
      expect(objects.blob(commit, name)).toBe(repo.git("rev-parse", `${commit}:${name}`));
    }
    expect(existsSync(join(repo.path, "injected"))).toBe(false);
  });
});

describe("repositoryRoot", () => {
  test("is the work-tree root, from the root or from a directory inside it", () => {
    repo.write("deep/er/file.txt", "x\n");
    expect(repositoryRoot(repo.path)).toBe(repo.path);
    expect(repositoryRoot(join(repo.path, "deep", "er"))).toBe(repo.path);
  });

  test("throws a GitStateError for a directory in no repository, and for one that is not there", () => {
    const plain = mkdtempSync(join(tmpdir(), "assay-git-plain-"));
    try {
      expect(() => repositoryRoot(plain)).toThrow(GitStateError);
      expect(() => repositoryRoot(join(plain, "missing"))).toThrow(GitStateError);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("openGitObjects", () => {
  let first: string;
  let second: string;
  beforeEach(() => {
    first = repo.commit("first");
    repo.write("src/a.txt", "alpha 2\n");
    repo.write("new.txt", "echo\n");
    second = repo.commit("second");
  });

  test("resolves a commit written in full, abbreviated, or in upper case, to its full lower-case id", () => {
    const objects = openGitObjects(repo.path);
    expect(objects.commit(first)).toBe(first);
    expect(objects.commit(first.slice(0, 7))).toBe(first);
    expect(objects.commit(second.slice(0, 12).toUpperCase())).toBe(second);
    expect(objects.commit(second.toUpperCase())).toBe(second);
  });

  test("answers undefined for a commit that is not there, and for an id that names something else", () => {
    const objects = openGitObjects(repo.path);
    expect(objects.commit("abcdef0123456789abcdef0123456789abcdef01")).toBeUndefined();
    // A blob's id is a valid id but not a commit.
    expect(objects.commit(repo.git("rev-parse", `${first}:src/a.txt`))).toBeUndefined();
  });

  test.each([
    "",
    "abc",
    "abcdef",
    "zzzzzzz",
    `${"a".repeat(41)}`,
    `${"a".repeat(63)}`,
    `${"a".repeat(65)}`,
    "HEAD",
    "main",
    "--output=never.txt",
    "-abcdef0",
  ])("does not take %j for a commit id, and does not ask git", (text) => {
    const objects = openGitObjects(repo.path);
    expect(objects.commit(text)).toBeUndefined();
    expect(objects.blob(text, "src/a.txt")).toBeUndefined();
    expect(objects.digest(text, "src/a.txt")).toBeUndefined();
    expect(existsSync(join(repo.path, "never.txt"))).toBe(false);
  });

  test("does not take an id with anything around it", () => {
    const objects = openGitObjects(repo.path);
    for (const text of [
      `${first.slice(0, 7)} `,
      ` ${first.slice(0, 7)}`,
      `${first}\n`,
      `-${first.slice(0, 7)}`,
    ]) {
      expect(objects.commit(text)).toBeUndefined();
    }
  });

  test("a blob is the id of the file's content at a commit: equal for equal content, different otherwise", () => {
    const objects = openGitObjects(repo.path);
    expect(objects.blob(first, "data/b.txt")).toBe(objects.blob(second, "data/b.txt") as string);
    expect(objects.blob(first, "src/a.txt")).not.toBe(objects.blob(second, "src/a.txt") as string);
    expect(objects.blob(first, "data/b.txt")).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a file the commit does not hold has no blob and no digest", () => {
    const objects = openGitObjects(repo.path);
    expect(objects.blob(first, "new.txt")).toBeUndefined();
    expect(objects.digest(first, "new.txt")).toBeUndefined();
    expect(objects.blob(second, "no/such/file.txt")).toBeUndefined();
    // A directory is not a file.
    expect(objects.digest(second, "src")).toBeUndefined();
  });

  test("a digest is the bare SHA-256 of the file's content at the commit, not of the work tree", () => {
    const objects = openGitObjects(repo.path);
    repo.write("src/a.txt", "edited after the commit\n");
    expect(objects.digest(first, "src/a.txt")).toBe(sha256("alpha\n"));
    expect(objects.digest(second.toUpperCase(), "src/a.txt")).toBe(sha256("alpha 2\n"));
  });

  test("a digest is of bytes, not text", () => {
    const bytes = Uint8Array.from([0, 255, 254, 10, 13, 128]);
    repo.write("bin.dat", bytes);
    const third = repo.commit("binary");
    expect(openGitObjects(repo.path).digest(third, "bin.dat")).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  });

  test("reads the 64-digit ids of a SHA-256 repository", () => {
    if (!sha256Supported()) return;
    const other = tempRepo({ objectFormat: "sha256" });
    try {
      other.write("src/a.txt", "x\n");
      const one = other.commit("one");
      other.write("src/a.txt", "y\n");
      const two = other.commit("two");
      expect(one).toHaveLength(64);
      const objects = openGitObjects(other.path);
      expect(objects.commit(one.toUpperCase())).toBe(one);
      expect(objects.commit(two.slice(0, 10))).toBe(two);
      expect(objects.blob(one, "src/a.txt")).toMatch(/^[0-9a-f]{64}$/);
      expect(objects.digest(two, "src/a.txt")).toBe(sha256("y\n"));
    } finally {
      other.remove();
    }
  });

  test("keeps an answer git gave: it is still the answer when the repository is gone", () => {
    const copy = tempRepo();
    const objects = openGitObjects(copy.path);
    copy.write("a.txt", "kept\n");
    const commit = copy.commit("only");
    expect(objects.commit(commit)).toBe(commit);
    const blob = objects.blob(commit, "a.txt");
    const digest = objects.digest(commit, "a.txt");
    expect(blob).toBeDefined();
    expect(digest).toBe(sha256("kept\n"));
    copy.remove();
    expect(objects.commit(commit)).toBe(commit);
    expect(objects.blob(commit, "a.txt")).toBe(blob as string);
    expect(objects.digest(commit, "a.txt")).toBe(digest as string);
    // What was never asked, or never answered, is not there.
    expect(objects.blob(commit, "b.txt")).toBeUndefined();
  });

  test("never keeps a failure: the same question is asked again and answered once git can", () => {
    const later = mkdtempSync(join(tmpdir(), "assay-git-later-"));
    const target = join(later, "clone");
    try {
      const objects = openGitObjects(target);
      // Nothing is run when the lookups are made, so a repository that is not there yet is not an error.
      expect(objects.commit(second)).toBeUndefined();
      expect(objects.blob(second, "src/a.txt")).toBeUndefined();
      expect(objects.digest(second, "src/a.txt")).toBeUndefined();
      execFileSync("git", ["clone", "-q", repo.path, target]);
      expect(objects.commit(second)).toBe(second);
      expect(objects.blob(second, "src/a.txt")).toBe(repo.git("rev-parse", `${second}:src/a.txt`));
      expect(objects.digest(second, "src/a.txt")).toBe(sha256("alpha 2\n"));
    } finally {
      rmSync(later, { recursive: true, force: true });
    }
  });

  test("a file missing now and committed later is found by the same instance", () => {
    const objects = openGitObjects(repo.path);
    expect(objects.blob(second, "later.txt")).toBeUndefined();
    repo.write("later.txt", "foxtrot\n");
    const third = repo.commit("third");
    expect(objects.blob(second, "later.txt")).toBeUndefined();
    expect(objects.blob(third, "later.txt")).toMatch(/^[0-9a-f]{40}$/);
  });
});
