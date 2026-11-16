import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// Pure checks used by prove-install.ts, kept apart so they can be tested without a network or an install.

/** A reference to an `@assay/*` package in a lockfile line that is not a plain local workspace one. */
const NOT_LOCAL = /:\/\/|\bfile:|\blink:|\bgit\+|\bgithub:|\bnpm:|\.\.\//;

/**
 * Problems with how a text `bun.lock` mentions `@assay/*` packages. Every mention must be a workspace one:
 * `"@assay/x": "workspace:*"` for a dependency, `@assay/x@workspace:vendor/assay/...` for the package itself.
 * A registry URL, a version range, a `file:` or `link:` path, a git source, or a path outside `vendor/assay/`
 * is a problem. Returns the problems, and how many `@assay/*` mentions were seen (zero is itself suspicious).
 */
export function lockfileProblems(text: string): { problems: string[]; mentions: number } {
  const problems: string[] = [];
  let mentions = 0;
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.includes("@assay/")) continue;
    mentions++;
    const where = `bun.lock line ${index + 1}`;
    if (NOT_LOCAL.test(line))
      problems.push(`${where} names @assay/* with a non-local source: ${line.trim()}`);
    for (const match of line.matchAll(/"(@assay\/[^"@]+)@([^"]*)"/g)) {
      const [, name, spec] = match;
      if (spec === undefined || !spec.startsWith("workspace:vendor/assay/")) {
        problems.push(`${where}: ${name} resolves to "${spec}", not a workspace under vendor/assay/`);
      }
    }
    for (const match of line.matchAll(/"(@assay\/[^"]+)":\s*"([^"]*)"/g)) {
      const [, name, spec] = match;
      if (spec !== "workspace:*")
        problems.push(`${where}: ${name} is required as "${spec}", not "workspace:*"`);
    }
  }
  return { problems, mentions };
}

/** Problems with where installed `@assay/*` entries really point: each real path must be inside `vendor/assay/` of the repository. */
export function containmentProblems(
  repoReal: string,
  entries: readonly { readonly link: string; readonly real: string }[],
): string[] {
  const vendor = join(repoReal, "vendor", "assay") + sep;
  return entries
    .filter((entry) => !(entry.real + sep).startsWith(vendor))
    .map((entry) => `${entry.link} resolves to ${entry.real}, outside ${vendor}`);
}

/**
 * Directories at or above `dir` that look like an Assay checkout or an installed Assay package: any of them
 * would make an Assay package reachable without the snapshot.
 */
export function assayAncestors(dir: string): string[] {
  const found: string[] = [];
  for (let current = resolve(dir); ; current = dirname(current)) {
    const manifest = join(current, "package.json");
    if (existsSync(manifest)) {
      try {
        const name = (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name;
        if (name === "assay" || (typeof name === "string" && name.startsWith("@assay/"))) {
          found.push(`${current} is package ${String(name)}`);
        }
      } catch {
        // An unreadable manifest is not an Assay checkout.
      }
    }
    if (existsSync(join(current, "node_modules", "@assay")))
      found.push(`${current}/node_modules/@assay exists`);
    if (dirname(current) === current) break;
  }
  return found;
}

/** `realpathSync` that tolerates a path which does not exist yet: the deepest existing ancestor is resolved. */
export function realpathLoose(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(absolute) === absolute) throw error;
    return join(realpathLoose(dirname(absolute)), basename(absolute));
  }
}

/** Whether `child` is `parent` or lies inside it, after resolving symbolic links on both. */
export function isInsideOrSame(parent: string, child: string): boolean {
  const rel = relative(realpathLoose(parent), realpathLoose(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Directories (relative to `root`, `.` first) of every workspace package a root manifest's `workspaces` globs name. */
export function workspacePackageDirs(root: string): string[] {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    workspaces?: string[];
  };
  const dirs = ["."];
  for (const pattern of manifest.workspaces ?? []) {
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      if (!existsSync(join(root, parent))) continue;
      for (const entry of readdirSync(join(root, parent), { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const dir = join(parent, entry.name);
        if (entry.isDirectory() && existsSync(join(root, dir, "package.json"))) dirs.push(dir);
      }
    } else if (existsSync(join(root, pattern, "package.json"))) dirs.push(pattern);
  }
  return dirs;
}

/** The `@assay/*` names a package directory's manifest lists in dependencies or devDependencies. */
export function declaredAssayDependencies(root: string, dir: string): string[] {
  const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]
    .filter((name) => name.startsWith("@assay/"))
    .sort();
}

/**
 * Every `node_modules/@assay/<name>` in the given workspace package directories, as link and real path. A link
 * whose target is missing is reported in `broken`, naming the link and where it points: that is the failure an
 * install proof exists to find. Only those `node_modules` directories are read, never the packages' sources.
 */
export function installedAssayEntries(
  root: string,
  packageDirs: readonly string[],
): { entries: { link: string; real: string }[]; broken: string[] } {
  const entries: { link: string; real: string }[] = [];
  const broken: string[] = [];
  for (const dir of packageDirs) {
    const scope = join(root, dir, "node_modules", "@assay");
    let names: string[];
    try {
      names = readdirSync(scope);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      const link = join(scope, name);
      const shown = relative(root, link);
      try {
        entries.push({ link: shown, real: realpathSync(link) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const target = lstatSync(link).isSymbolicLink() ? ` -> ${readlinkSync(link)}` : "";
        broken.push(`${shown}${target} is a dangling link: its target does not exist`);
      }
    }
  }
  return { entries, broken };
}

/** One runtime resolution of a declared `@assay/*` dependency from a package directory. */
export interface ResolutionRow {
  readonly parent: string;
  readonly spec: string;
  /** The resolved path, or `UNRESOLVED ...` when the runtime could not resolve it. */
  readonly result: string;
}

/**
 * Problems with runtime resolutions of declared dependencies. Only declared dependencies are probed, so an
 * unresolved one is always a problem, and a resolved one must land inside `vendor/assay/` of the repository.
 */
export function resolutionProblems(repoReal: string, rows: readonly ResolutionRow[]): string[] {
  const problems: string[] = [];
  for (const row of rows) {
    const where = relative(repoReal, row.parent) || ".";
    if (row.result.startsWith("UNRESOLVED")) {
      problems.push(`${where} declares ${row.spec} but it does not resolve: ${row.result}`);
      continue;
    }
    let real: string;
    try {
      real = realpathSync(row.result);
    } catch {
      problems.push(`${where} resolves ${row.spec} to ${row.result}, which does not exist`);
      continue;
    }
    problems.push(...containmentProblems(repoReal, [{ link: `${where} -> ${row.spec}`, real }]));
  }
  return problems;
}

/** Tracked paths (from `git ls-files`) that have a `node_modules` path segment. */
export function trackedNodeModules(lsFiles: string): string[] {
  return lsFiles.split("\n").filter((line) => line.length > 0 && line.split("/").includes("node_modules"));
}

/** Parsed `assay import --json` fields the idempotence check reads. */
export interface ImportCounts {
  readonly total: number;
  readonly stored: number;
  readonly unchanged: number;
  readonly conflicts: number;
  readonly noop: boolean;
}

/** Problems with a first import and an identical second one: the first stores everything, the second nothing. */
export function importIdempotenceProblems(first: ImportCounts, second: ImportCounts): string[] {
  const problems: string[] = [];
  if (first.total <= 0 || first.stored !== first.total || first.unchanged !== 0 || first.conflicts !== 0)
    problems.push(`the first import did not store every record: ${JSON.stringify(first)}`);
  if (
    second.total !== first.total ||
    second.stored !== 0 ||
    second.conflicts !== 0 ||
    second.unchanged !== second.total ||
    !second.noop
  )
    problems.push(
      `the second import was not a no-op over the same ${first.total} records: ${JSON.stringify(second)}`,
    );
  return problems;
}

/**
 * Problems with the combined, in-order output of `bun run validate` (verify, then type check, then tests): the
 * verifier's success line, the type check's command followed by silence until the test command, and a test
 * summary with passes and no failures, in that order.
 */
export function validateProblems(output: string): string[] {
  const problems: string[] = [];
  const verified = output.indexOf("vendor/assay verified");
  const tsc = /^\$ .*\btsc\b.*$/m.exec(output);
  const tests = /^\$ .*\bbun test\b.*$/m.exec(output);
  const pass = /^\s*([1-9]\d*) pass$/m.exec(output);
  const noFail = /^\s*0 fail$/m.exec(output);
  if (verified < 0) problems.push("the verifier's success line (vendor/assay verified) is missing");
  if (tsc === null) problems.push("the type check command (tsc) did not run");
  if (tests === null) problems.push("the test command (bun test) did not run");
  if (pass === null) problems.push("the test summary shows no passing tests");
  if (noFail === null) problems.push("the test summary does not show 0 fail");
  if (problems.length > 0 || tsc === null || tests === null || pass === null || noFail === null)
    return problems;
  if (!(verified < tsc.index && tsc.index < tests.index && tests.index < pass.index))
    problems.push("verify, type check, and tests did not run in that order");
  const between = output.slice(tsc.index + tsc[0].length, tests.index);
  if (between.trim() !== "") problems.push(`the type check printed output:\n${between.trim()}`);
  return problems;
}
