import { chmodSync, closeSync, existsSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { PROJECT_ID_RULE, isProjectId } from "@assay/records";
import { StoreLocationError } from "./errors";

export type Environment = Readonly<Record<string, string | undefined>>;

export function assertProjectName(project: string): void {
  if (!isProjectId(project)) {
    throw new StoreLocationError(
      `project name ${JSON.stringify(project)} cannot name a store directory: use ${PROJECT_ID_RULE}`,
    );
  }
}

/**
 * Where a project's store lives by default: a private per-user data directory,
 * `$XDG_DATA_HOME/assay/projects/<project>/store.sqlite`, or `~/.local/share/...` when
 * `XDG_DATA_HOME` is unset or not absolute. Nothing is created.
 *
 * The location is refused when it would sit inside a git repository or inside a `.agents` directory
 * (the memory vault), so evidence can never be committed or pushed by accident. `env` defaults to the
 * process environment; tests pass their own.
 */
export function resolveStorePath(options: { project: string; env?: Environment }): string {
  assertProjectName(options.project);
  const env = options.env ?? process.env;
  const xdg = env.XDG_DATA_HOME;
  let dataHome: string;
  if (xdg !== undefined && isAbsolute(xdg)) {
    dataHome = xdg;
  } else {
    const home = env.HOME;
    if (home === undefined || !isAbsolute(home)) {
      throw new StoreLocationError(
        "cannot work out the default store location: neither an absolute XDG_DATA_HOME nor an absolute HOME is set; pass an explicit store path",
      );
    }
    dataHome = join(home, ".local", "share");
  }
  const path = join(dataHome, "assay", "projects", options.project, "store.sqlite");
  assertOutsideRepositories(path);
  return path;
}

/**
 * The path with every existing symbolic link resolved: the real location of the deepest existing
 * ancestor, followed by the segments that do not exist yet.
 */
function resolveThroughLinks(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  for (;;) {
    try {
      return resolve(realpathSync(existing), relative(existing, absolute));
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return absolute;
      existing = parent;
    }
  }
}

function findRepositoryAncestor(path: string): string | undefined {
  let directory = dirname(path);
  for (;;) {
    if (basename(directory) === ".agents" || existsSync(join(directory, ".git"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * The git repository or memory directory `path` lies inside, judged on the path as written and on
 * where it really lies once symbolic links are resolved; undefined when it lies inside none. The one
 * rule behind both the default store location and where an export may be written.
 */
export function repositoryContaining(path: string): string | undefined {
  return findRepositoryAncestor(resolve(path)) ?? findRepositoryAncestor(resolveThroughLinks(path));
}

/**
 * Throws when `path` is inside a git repository or inside a `.agents` directory, judged both on the
 * path as written and on where it really lies once symbolic links are resolved, so a link into a
 * work tree is refused too.
 */
export function assertOutsideRepositories(path: string): void {
  const inside = repositoryContaining(path);
  if (inside !== undefined) {
    throw new StoreLocationError(
      `store location ${path} is inside ${inside}, a repository or memory directory; evidence must stay outside every repository (set XDG_DATA_HOME elsewhere or pass an explicit store path)`,
    );
  }
}

/**
 * Creates the store's missing directories (mode 0700) and its file (mode 0600). Existing
 * directories are left as they are. The database engine gives its side files the file's mode.
 */
export function preparePrivateFile(path: string): void {
  const missing: string[] = [];
  for (let directory = dirname(path); !existsSync(directory); directory = dirname(directory)) {
    missing.push(directory);
  }
  for (const directory of missing.reverse()) {
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      // Another process creating the same directory at the same moment is fine.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    chmodSync(directory, 0o700);
  }
  closeSync(openSync(path, "a", 0o600));
}
