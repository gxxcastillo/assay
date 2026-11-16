import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// A temporary Git repository for the tests, made in the system's temp directory with its own identity and
// no signing, so nothing about the machine's Git configuration matters. Its files and names are invented.

export interface TempRepo {
  /** The work-tree root, as `git rev-parse --show-toplevel` writes it. */
  readonly path: string;
  /** Runs git in the work tree and returns its trimmed output. */
  git(...args: string[]): string;
  /** Writes (or replaces) a file in the work tree, making its directories. */
  write(file: string, text: string | Uint8Array): void;
  /** Stages everything and commits; returns the commit id. */
  commit(message: string): string;
  remove(): void;
}

export function tempRepo(options: { readonly objectFormat?: "sha1" | "sha256" } = {}): TempRepo {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "assay-git-")));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Invented Author",
        "-c",
        "user.email=invented@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "--literal-pathspecs",
        ...args,
      ],
      { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "-q", `--object-format=${options.objectFormat ?? "sha1"}`);
  return {
    path,
    git,
    write(file, text) {
      mkdirSync(dirname(join(path, file)), { recursive: true });
      writeFileSync(join(path, file), text);
    },
    commit(message) {
      git("add", "-A");
      git("commit", "-q", "-m", message);
      return git("rev-parse", "HEAD");
    },
    remove() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

/** Runs `use` with an empty temporary directory that is not a repository, and removes it afterwards. */
export function withDirectory<T>(prefix: string, use: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return use(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Whether this machine's Git can make a SHA-256 repository. */
export function sha256Supported(): boolean {
  try {
    const repo = tempRepo({ objectFormat: "sha256" });
    repo.remove();
    return true;
  } catch {
    return false;
  }
}
