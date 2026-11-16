import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Reads what a Git work tree says about a chosen set of files: the checked-out commit, which of the files
// differ from it, their digests now, and what a commit holds of them. Every function takes the work-tree
// root from its caller; none finds a repository from the working directory, a project or this checkout.
// Git is run with an argument array, never through a shell, and with `--literal-pathspecs`, so a file name
// is only ever a name (a leading `-` or `:`, a space or newline, `*` and `[` mean nothing special).

/** The state of a chosen set of files in a work tree, as a caller records it. */
export interface GitFileState {
  /** The full id of the checked-out commit (40 hex digits). */
  commit: string;
  /** Whether any of the files differs from the commit (modified, deleted, staged or untracked). */
  dirty: boolean;
  /** Sorted, work-tree-relative paths of the files that differ from the commit. */
  changedPaths: string[];
  /** The SHA-256 (lower-case hex, no prefix) of each file as it is in the work tree now, by path. */
  files: Record<string, string>;
}

/** Git, or a file, could not say what the state is, so nothing is guessed. */
export class GitStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitStateError";
  }
}

/** A commit id as Git writes one: 7 to 40 hex digits (an abbreviation or a SHA-1 id) or the 64 of a SHA-256 id. */
const COMMIT = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/i;

/** Runs git in `repository` and returns its output; `stderr` says whether git's error text is kept ("pipe") or dropped. */
function run(
  repository: string,
  args: string[],
  stderr: "pipe" | "ignore",
  limits: { maxBuffer?: number } = {},
): Buffer {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd: repository,
    stdio: ["ignore", "pipe", stderr],
    ...limits,
  });
}

function git(repository: string, args: string[]): string {
  try {
    return run(repository, args, "pipe").toString("utf8");
  } catch (error) {
    const text =
      error instanceof Error && "stderr" in error ? String((error as { stderr: unknown }).stderr).trim() : "";
    throw new GitStateError(`git ${args[0]} failed in ${repository}${text === "" ? "" : `: ${text}`}`);
  }
}

/** The paths of `git status --porcelain -z`: a rename or copy entry is followed by its source, which is skipped. */
function porcelainPaths(output: string): string[] {
  const entries = output.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? "";
    paths.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R") i++;
  }
  return paths;
}

/** The root of the work tree that contains `directory`. Throws a `GitStateError` when it is in none. */
export function repositoryRoot(directory: string): string {
  return git(directory, ["rev-parse", "--show-toplevel"]).trim();
}

/**
 * The commit and the state of `files` in the work tree at `repository`: the checked-out commit, whether
 * any of the files differs from it, and the files' present digests. Read fresh on every call; nothing is
 * kept. Throws a `GitStateError` when Git cannot say, when HEAD is not a 40-digit commit id (a SHA-256
 * repository is refused), or when a file cannot be read (a deleted file always ends here), and never guesses.
 * An empty selection reports no changed paths and `dirty: false`; the rest of the work tree is never read.
 */
export function readFileState(repository: string, files: readonly string[]): GitFileState {
  const commit = git(repository, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new GitStateError(`git gave ${JSON.stringify(commit)} for HEAD, not a commit id`);
  }
  // With no pathspec, status would report the whole work tree, so an empty selection asks nothing.
  const status =
    files.length === 0
      ? ""
      : git(repository, ["status", "--porcelain", "-z", "--untracked-files=all", "--", ...files]);
  const changedPaths = [...new Set(porcelainPaths(status))].sort();
  const digests: Record<string, string> = {};
  for (const path of [...files].sort()) {
    try {
      digests[path] = createHash("sha256")
        .update(readFileSync(join(repository, path)))
        .digest("hex");
    } catch {
      throw new GitStateError(`the file ${path} cannot be read in ${repository}`);
    }
  }
  return { commit, dirty: changedPaths.length > 0, changedPaths, files: digests };
}

/**
 * What Git says about commits and the files in them, read from one repository. A commit's content never
 * changes, so an answer Git gave is kept; an answer it could not give (it failed, or the commit or file
 * is not there) is never kept, so it is asked again next time. Nothing depends on the order of the calls.
 * Each lookup takes a commit as 7 to 40 hex digits or the 64 of a SHA-256 id, in either case; anything
 * else answers `undefined` without asking Git.
 */
export interface GitObjects {
  /** The full commit id `commit` names, or undefined when it names no commit there. */
  commit(commit: string): string | undefined;
  /** The id of the file's content at a commit, or undefined when the commit holds no such file. */
  blob(commit: string, path: string): string | undefined;
  /** The SHA-256 (lower-case hex, no prefix) of the file's content at a commit, or undefined when the commit holds no such file. */
  digest(commit: string, path: string): string | undefined;
}

function gitText(repository: string, args: string[]): string | undefined {
  try {
    return run(repository, args, "ignore").toString("utf8").trim();
  } catch {
    return undefined;
  }
}

function digestAt(repository: string, commit: string, path: string): string | undefined {
  try {
    const content = run(repository, ["cat-file", "blob", `${commit}:${path}`], "ignore", {
      maxBuffer: 64 * 1024 * 1024,
    });
    return createHash("sha256").update(content).digest("hex");
  } catch {
    return undefined;
  }
}

/** Lookups in the repository at `repository`, each remembering only the answers Git gave. Nothing is run until one is asked. */
export function openGitObjects(repository: string): GitObjects {
  const commits = new Map<string, string>();
  const blobs = new Map<string, string>();
  const digests = new Map<string, string>();
  // Only a hex id is passed on (so a value starting with "-" is never read as an option), in the lower
  // case Git writes; anything else is answered without asking Git.
  const lookup = (
    kept: Map<string, string>,
    commit: string,
    path: string | undefined,
    ask: (id: string) => string | undefined,
  ): string | undefined => {
    if (!COMMIT.test(commit)) return undefined;
    const id = commit.toLowerCase();
    const key = path === undefined ? id : `${id}\0${path}`;
    const known = kept.get(key);
    if (known !== undefined) return known;
    const answer = ask(id);
    if (answer !== undefined) kept.set(key, answer);
    return answer;
  };
  return {
    commit: (commit) =>
      lookup(commits, commit, undefined, (id) =>
        gitText(repository, ["rev-parse", "--verify", "--quiet", `${id}^{commit}`]),
      ),
    blob: (commit, path) =>
      lookup(blobs, commit, path, (id) =>
        gitText(repository, ["rev-parse", "--verify", "--quiet", `${id}:${path}`]),
      ),
    digest: (commit, path) => lookup(digests, commit, path, (id) => digestAt(repository, id, path)),
  };
}
