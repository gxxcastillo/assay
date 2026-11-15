import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { SnapshotError } from "./closure";

// Where a snapshot's provenance comes from: the exact upstream commit, and proof that the bytes about to
// be copied are the bytes of that commit. Injectable so tests can use synthetic sources.

export interface SourceState {
  /** The full hash of the upstream commit the snapshot is of. */
  commit(): string;
  /**
   * Reasons the given files (relative path -> working-tree bytes) are not exactly what the commit holds:
   * modified, staged, untracked, or ignored. Empty when all are clean. Other paths are not considered.
   */
  dirty(files: ReadonlyMap<string, Uint8Array>): string[];
}

function git(root: string, args: readonly string[]): { ok: boolean; out: Buffer; err: string } {
  const result = Bun.spawnSync(["git", "--literal-pathspecs", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return { ok: result.exitCode === 0, out: Buffer.from(result.stdout), err: result.stderr.toString().trim() };
}

/** The state of a git work tree whose root is `root`: HEAD, compared with the working-tree bytes. */
export function gitSourceState(root: string): SourceState {
  const mustGit = (args: readonly string[]): string => {
    const result = git(root, args);
    if (!result.ok) throw new SnapshotError([`git ${args.join(" ")} failed in ${root}: ${result.err}`]);
    return result.out.toString().trim();
  };
  return {
    commit() {
      const top = mustGit(["rev-parse", "--show-toplevel"]);
      if (realpathSync(top) !== realpathSync(root)) {
        throw new SnapshotError([`${root} is not the root of a git work tree (its root is ${top})`]);
      }
      return mustGit(["rev-parse", "HEAD"]);
    },
    dirty(files) {
      const paths = [...files.keys()].sort();
      const tracked = new Map<string, string>(); // path -> blob id at HEAD
      const listing = mustGit(["ls-tree", "-r", "-z", "HEAD", "--", ...paths]);
      for (const entry of listing.split("\0")) {
        const tab = entry.indexOf("\t");
        if (tab < 0) continue;
        const [, type, oid] = entry.slice(0, tab).split(" ");
        if (type === "blob" && oid) tracked.set(entry.slice(tab + 1), oid);
      }
      const reasons: string[] = [];
      for (const path of paths) {
        const oid = tracked.get(path);
        const bytes = files.get(path) as Uint8Array;
        if (oid === undefined) {
          reasons.push(`${path} is not in the commit (untracked, ignored, or added but not committed)`);
          continue;
        }
        const algorithm = oid.length === 64 ? "sha256" : "sha1";
        const blob = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        if (blob !== oid) reasons.push(`${path} differs from the commit (uncommitted edit)`);
      }
      return reasons;
    },
  };
}
