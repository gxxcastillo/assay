import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { ALLOWLIST, type Allowlist } from "./allowlist";
import { SnapshotError, deriveFileSet } from "./closure";
import { README_PATH, renderReadme } from "./readme";
import { type SourceState, gitSourceState } from "./source";
import {
  RECORD_FILE,
  type UpstreamRecord,
  compare,
  expectedDigests,
  isSafeRelativePath,
  listFiles,
  parseUpstream,
  sha256Hex,
  verifyVendor,
} from "./verify";

// Take a snapshot of Assay into a consumer repository as `vendor/assay/`, or update the one there.
//
// An update is staged and checked completely before anything installed changes:
//   1. derive the file set from the allowlist and check the source is clean at an exact commit;
//   2. preflight: compare the installed owned files with the digests recorded last time (any difference
//      aborts, writing nothing) and look for unowned files in the way;
//   3. build the whole new snapshot in `vendor/.assay-staging/new` and verify it as a consumer would;
//   4. copy each file about to be replaced or removed into `vendor/.assay-staging/backup`, write a journal
//      that says "applying", then move the new files into place (each move is one atomic rename on the same
//      filesystem) and write `UPSTREAM.json` last, which is the commit point;
//   5. mark the journal "committed" and delete the staging directory.
// A failure after step 4 begins rolls back from the backup. A process that dies mid-way leaves the staging
// directory and journal behind; `recover` rolls the installed tree back to the previous snapshot exactly.
// Until then the next snapshot refuses to run. Nothing outside the owned list is ever written or deleted.

const STAGING_NAME = ".assay-staging";

export interface SnapshotOptions {
  /** The Assay checkout to take the snapshot from. */
  readonly source: string;
  /** The consumer repository root; the snapshot lands in `<target>/vendor/assay`. */
  readonly target: string;
  readonly allowlist?: Allowlist;
  /** Where the commit and cleanliness come from; defaults to git in `source`. */
  readonly state?: SourceState;
  /** The Bun version verified in the consumer, for the generated README; reused from the last snapshot. */
  readonly bunVersion?: string;
  /** Replace or restore owned files that were edited locally, instead of aborting. */
  readonly discardLocalEdits?: boolean;
  /** Preflight and report; write nothing. */
  readonly dryRun?: boolean;
  /** Roll back at once when applying fails (default true). Tests turn it off to simulate a killed process. */
  readonly autoRollback?: boolean;
  /** Called at named points; a throw simulates a failure there. */
  readonly onStep?: (step: string) => void;
}

export interface SnapshotResult {
  readonly status: "unchanged" | "updated" | "would-update";
  readonly commit: string;
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
  readonly unchanged: readonly string[];
  /** True when `UPSTREAM.json` changes (it always does when anything else does, or the commit moves). */
  readonly provenanceChanged: boolean;
  /** Owned files with local edits that were replaced or removed under `discardLocalEdits`. */
  readonly discarded: readonly string[];
  /** Files under `vendor/assay` that the snapshot does not own and left alone. */
  readonly warnings: readonly string[];
}

interface Journal {
  readonly phase: "applying" | "committed";
  readonly vendorExisted: boolean;
  readonly liveExisted: boolean;
  readonly touched: readonly { readonly path: string; readonly backup: boolean }[];
}

export function snapshot(options: SnapshotOptions): SnapshotResult {
  const source = resolve(options.source);
  const target = resolve(options.target);
  const allowlist = options.allowlist ?? ALLOWLIST;
  const step = options.onStep ?? (() => {});
  const vendorRoot = join(target, "vendor");
  const live = join(vendorRoot, "assay");
  const staging = join(vendorRoot, STAGING_NAME);
  const shown = (path: string): string => relative(target, path);

  if (!isDirectory(target)) throw new SnapshotError([`${target} is not a directory`]);
  if (realpathSync(target) === realpathSync(source)) {
    throw new SnapshotError(["the target is the Assay checkout itself; give a consumer repository"]);
  }
  if (existsSync(staging)) throw stagingPresent(shown(staging));
  for (const dir of [vendorRoot, live]) {
    if (existsSync(dir) && lstatSync(dir).isSymbolicLink())
      throw new SnapshotError([`${shown(dir)} is a symbolic link`]);
  }

  // 1. The new snapshot's content, and proof that it is the content of one clean commit.
  const derived = deriveFileSet(source, allowlist);
  const upstream = new Map<string, Buffer>(
    derived.files.map((file) => [file, readFileSync(join(source, file))]),
  );
  const state = options.state ?? gitSourceState(source);
  const commit = state.commit();
  const dirty = state.dirty(upstream);
  if (dirty.length > 0) {
    throw new SnapshotError([
      `the snapshot's files are not exactly what commit ${commit.slice(0, 12)} holds; commit or discard these first:`,
      ...dirty.map((reason) => `  ${reason}`),
    ]);
  }

  const previous = loadPrevious(live, shown);
  const previousReadme = previous?.generated[README_PATH]?.parameters.bun;
  const bun = options.bunVersion ?? previousReadme;
  if (bun === undefined || !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(bun)) {
    throw new SnapshotError([
      "give the Bun version this consumer's verification ran on, as --bun-version <x.y.z> (the generated README states it)",
    ]);
  }
  for (const reserved of [README_PATH, RECORD_FILE]) {
    if (upstream.has(reserved))
      throw new SnapshotError([`${reserved} is reserved for the generated snapshot files`]);
  }

  const readme = Buffer.from(renderReadme({ bun }));
  const record: UpstreamRecord = {
    schema: 1,
    source: { commit },
    packages: derived.packages,
    files: Object.fromEntries([...upstream].map(([file, bytes]) => [file, sha256Hex(bytes)])),
    transformations: [],
    generated: { [README_PATH]: { sha256: sha256Hex(readme), parameters: { bun } } },
    owned: [...upstream.keys(), README_PATH].sort(compare),
  };
  const recordText = canonicalJson(record);
  const content = new Map<string, Buffer>([...upstream, [README_PATH, readme]]);

  // 2. Preflight: every conflict is found before anything is written.
  const conflicts: string[] = [];
  const discarded: string[] = [];
  const previousDigests = previous ? expectedDigests(previous) : new Map<string, string>();
  // A directory or symbolic link where the snapshot put a file is not a local edit that a flag may discard:
  // replacing or deleting it is not something the snapshot does, so it aborts whatever the options say.
  const blocked: string[] = [];
  for (const path of [...previousDigests.keys(), RECORD_FILE].sort(compare)) {
    if (fileState(join(live, path)) === "not-a-file")
      blocked.push(`${path} is a directory or symbolic link, not the regular file the snapshot installed`);
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
      const stat = statOrUndefined(join(live, dir));
      if (stat && !stat.isDirectory())
        blocked.push(`${dir} is a symbolic link or file, not a directory, but ${path} is inside it`);
    }
  }
  if (blocked.length > 0) {
    throw new SnapshotError([
      `owned paths under ${shown(live)} are not what the snapshot installed; nothing was written. --discard-local-edits does not replace a directory or symbolic link; move it away or restore it from git:`,
      ...[...new Set(blocked)].map((reason) => `  ${reason}`),
    ]);
  }
  for (const [path, digest] of [...previousDigests].sort(([a], [b]) => compare(a, b))) {
    const current = fileState(join(live, path));
    if (current === "missing") discarded.push(`${path} was deleted locally`);
    else if (current !== "not-a-file" && sha256Hex(current) !== digest)
      discarded.push(`${path} was edited locally`);
  }
  if (discarded.length > 0 && !options.discardLocalEdits) {
    throw new SnapshotError([
      `${shown(live)} has local changes to owned files; nothing was written. Review them (git diff), or pass --discard-local-edits to replace them:`,
      ...discarded.map((reason) => `  ${reason}`),
    ]);
  }
  for (const [path, bytes] of content) {
    if (previousDigests.has(path)) continue;
    const current = fileState(join(live, path));
    if (current !== "missing" && (current === "not-a-file" || !current.equals(bytes))) {
      conflicts.push(`${path} already exists and is not part of the previous snapshot`);
    }
  }
  for (const path of content.keys()) {
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
      const stat = statOrUndefined(join(live, dir));
      if (stat && !stat.isDirectory())
        conflicts.push(`${dir} exists and is not a directory, but ${path} must go inside it`);
    }
  }
  if (conflicts.length > 0) {
    throw new SnapshotError([
      `unowned files are in the way under ${shown(live)}; nothing was written:`,
      ...conflicts.map((c) => `  ${c}`),
    ]);
  }

  // The plan.
  const added: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const [path, bytes] of [...content].sort(([a], [b]) => compare(a, b))) {
    const current = fileState(join(live, path));
    if (current === "missing") added.push(path);
    else if (current === "not-a-file" || !current.equals(bytes)) changed.push(path);
    else unchanged.push(path);
  }
  const removed = [...previousDigests.keys()].filter((path) => !content.has(path)).sort(compare);
  const existingRecord = fileState(join(live, RECORD_FILE));
  const provenanceChanged =
    existingRecord === "missing" ||
    existingRecord === "not-a-file" ||
    existingRecord.toString() !== recordText;
  const owned = new Set([...content.keys(), ...previousDigests.keys(), RECORD_FILE]);
  const warnings = isDirectory(live)
    ? listFiles(live)
        .filter((path) => !owned.has(path))
        .map((path) => `${path} is not owned by the snapshot and was left alone`)
    : [];
  const result = (status: SnapshotResult["status"]): SnapshotResult => ({
    status,
    commit,
    added,
    changed,
    removed,
    unchanged,
    provenanceChanged,
    discarded: options.discardLocalEdits ? discarded : [],
    warnings,
  });

  if (added.length === 0 && changed.length === 0 && removed.length === 0 && !provenanceChanged)
    return result("unchanged");
  if (options.dryRun) return result("would-update");

  // 3. Stage the complete new snapshot, and check it as a consumer would.
  const vendorExisted = existsSync(vendorRoot);
  const liveExisted = existsSync(live);
  const autoRollback = options.autoRollback ?? true;
  mkdirSync(vendorRoot, { recursive: true });
  step("preflighted");
  createStaging(staging, shown(staging));
  let journal: Journal | undefined;
  try {
    const stagedNew = join(staging, "new");
    for (const [path, bytes] of content) {
      const exec = upstream.has(path) && (statSync(join(source, path)).mode & 0o111) !== 0;
      writeNew(join(stagedNew, path), bytes, exec ? 0o755 : 0o644);
    }
    writeNew(join(stagedNew, RECORD_FILE), Buffer.from(recordText), 0o644);
    step("staged");
    validateStaged(stagedNew);
    step("validated");

    // 4. Back up what will change, journal, then apply with the record last.
    const writes = [...added, ...changed];
    const touched = [...writes, ...removed];
    if (provenanceChanged) touched.push(RECORD_FILE);
    const backups = touched.map((path) => {
      const had = fileState(join(live, path)) !== "missing";
      if (had) copyInto(join(live, path), join(staging, "backup", path));
      return { path, backup: had };
    });
    journal = { phase: "applying", vendorExisted, liveExisted, touched: backups };
    writeFileAtomic(join(staging, "journal.json"), Buffer.from(canonicalJson(journal)), 0o644);
    step("journaled");

    mkdirSync(live, { recursive: true });
    let n = 0;
    for (const path of writes) {
      step(`apply:${n++}`);
      mkdirSync(dirname(join(live, path)), { recursive: true });
      renameSync(join(stagedNew, path), join(live, path));
    }
    for (const path of removed) {
      step(`apply:${n++}`);
      rmSync(join(live, path), { force: true });
    }
    pruneEmpty(live, removed);
    step("apply:record");
    if (provenanceChanged) renameSync(join(stagedNew, RECORD_FILE), join(live, RECORD_FILE));
    step("applied");

    // 5. Commit.
    journal = { ...journal, phase: "committed" };
    writeFileAtomic(join(staging, "journal.json"), Buffer.from(canonicalJson(journal)), 0o644);
    step("committed");
    rmSync(staging, { recursive: true, force: true });
  } catch (error) {
    if (autoRollback) {
      try {
        if (journal?.phase === "applying") rollback(live, staging, journal);
        rmSync(staging, { recursive: true, force: true });
        if (!vendorExisted) tryRmdir(vendorRoot);
      } catch (rollbackError) {
        throw new SnapshotError([
          `the update failed (${(error as Error).message}) and restoring the previous snapshot also failed (${(rollbackError as Error).message}); run again with --recover`,
        ]);
      }
    }
    throw error;
  }
  return result("updated");
}

function stagingPresent(display: string): SnapshotError {
  return new SnapshotError([
    `${display} exists: an earlier update did not finish, or another update is running. Run again with --recover to restore the previous snapshot, then retry`,
  ]);
}

/**
 * Create the staging directory, which doubles as the lock: it is made non-recursively, so a second run (or
 * one that slipped in after the existence check) finds it present and gets the same refusal.
 */
export function createStaging(staging: string, display: string): void {
  try {
    mkdirSync(staging);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw stagingPresent(display);
    throw error;
  }
}

export interface RecoverResult {
  readonly action: "nothing-to-recover" | "discarded-staging" | "rolled-back" | "finished-commit";
  /** Digest and dependency problems found in the installed tree afterwards; empty when it is sound. */
  readonly problems: readonly string[];
}

/** Restore the installed tree after an interrupted update, and remove the staging directory. */
export function recover(targetPath: string): RecoverResult {
  const target = resolve(targetPath);
  const vendorRoot = join(target, "vendor");
  const live = join(vendorRoot, "assay");
  const staging = join(vendorRoot, STAGING_NAME);
  if (!existsSync(staging)) return { action: "nothing-to-recover", problems: [] };

  let action: RecoverResult["action"] = "discarded-staging";
  const journalPath = join(staging, "journal.json");
  if (existsSync(journalPath)) {
    let journal: Journal;
    try {
      journal = parseJournal(readFileSync(journalPath, "utf8"));
    } catch (error) {
      throw new SnapshotError([
        `${relative(target, journalPath)} is unreadable (${(error as Error).message}); restore vendor/assay from git and delete ${relative(target, staging)}`,
      ]);
    }
    if (journal.phase === "applying") {
      rollback(live, staging, journal);
      action = "rolled-back";
    } else {
      action = "finished-commit";
    }
    rmSync(staging, { recursive: true, force: true });
    if (action === "rolled-back" && !journal.vendorExisted) tryRmdir(vendorRoot);
  } else {
    // The journal is written, atomically, before the first installed file changes: without one, nothing did.
    rmSync(staging, { recursive: true, force: true });
  }
  const problems = existsSync(join(live, RECORD_FILE))
    ? verifyVendor({ vendorDir: live }).problems.map((p) => `[${p.kind}] ${p.message}`)
    : [];
  return { action, problems };
}

function rollback(live: string, staging: string, journal: Journal): void {
  for (const { path, backup } of [...journal.touched].reverse()) {
    const dest = join(live, path);
    if (backup) {
      mkdirSync(dirname(dest), { recursive: true });
      const bytes = readFileSync(join(staging, "backup", path));
      const current = fileState(dest);
      if (current !== "missing" && current !== "not-a-file" && current.equals(bytes)) continue;
      const mode = statSync(join(staging, "backup", path)).mode & 0o777;
      writeFileAtomic(dest, bytes, mode);
    } else {
      rmSync(dest, { force: true });
    }
  }
  pruneEmpty(
    live,
    journal.touched.map((t) => t.path),
  );
  if (!journal.liveExisted) tryRmdir(live);
}

function parseJournal(text: string): Journal {
  const raw: unknown = JSON.parse(text);
  const r = raw as Partial<Journal>;
  if (
    typeof raw !== "object" ||
    raw === null ||
    (r.phase !== "applying" && r.phase !== "committed") ||
    typeof r.vendorExisted !== "boolean" ||
    typeof r.liveExisted !== "boolean" ||
    !Array.isArray(r.touched) ||
    !r.touched.every((t) => isSafeRelativePath(t?.path) && typeof t.backup === "boolean")
  ) {
    throw new Error("not a snapshot journal");
  }
  return r as Journal;
}

function loadPrevious(live: string, shown: (path: string) => string): UpstreamRecord | undefined {
  if (!existsSync(live)) return undefined;
  if (!isDirectory(live)) throw new SnapshotError([`${shown(live)} exists and is not a directory`]);
  const recordPath = join(live, RECORD_FILE);
  if (!existsSync(recordPath)) {
    if (readdirSync(live).length === 0) return undefined;
    throw new SnapshotError([
      `${shown(live)} has files but no ${RECORD_FILE}, so what the snapshot owns is unknown; move them away or restore ${RECORD_FILE} from git`,
    ]);
  }
  try {
    return parseUpstream(readFileSync(recordPath, "utf8"));
  } catch (error) {
    throw new SnapshotError([`${shown(recordPath)}: ${(error as Error).message}; restore it from git`]);
  }
}

/** Everything a consumer's own checks would look at, run on the staged tree before it is installed. */
function validateStaged(stagedDir: string): void {
  const verified = verifyVendor({ vendorDir: stagedDir });
  const problems = verified.problems.map((p) => `[${p.kind}] ${p.message}`);
  const record = verified.record;
  if (record) {
    const inPackage = (file: string): boolean => record.packages.some((p) => file.startsWith(`${p.path}/`));
    const rootFiles = Object.keys(record.files).filter((file) => !inPackage(file));
    try {
      const derived = deriveFileSet(stagedDir, {
        packages: record.packages.map((p) => p.path),
        files: rootFiles,
      });
      const recorded = Object.keys(record.files).sort(compare);
      for (const file of derived.files)
        if (!Object.hasOwn(record.files, file))
          problems.push(`staged tree imports ${file}, which is not in the snapshot`);
      for (const file of recorded)
        if (!derived.files.includes(file))
          problems.push(`${file} is in the snapshot but nothing exports or imports it`);
      if (packageList(derived.packages) !== packageList(record.packages))
        problems.push("package list differs from the staged manifests");
      for (const bin of derived.bins) {
        const text = readFileSync(join(stagedDir, bin), "utf8");
        if (!/^#!.*\bbun\b/.test(text)) problems.push(`${bin}: the CLI entry has no bun shebang line`);
        try {
          new Bun.Transpiler({ loader: "ts" }).transformSync(text);
        } catch (error) {
          problems.push(`${bin}: the CLI entry does not parse (${(error as Error).message})`);
        }
      }
    } catch (error) {
      if (error instanceof SnapshotError) problems.push(...error.problems);
      else throw error;
    }
  }
  if (problems.length > 0)
    throw new SnapshotError([
      "the staged snapshot failed verification; nothing was installed:",
      ...problems.map((p) => `  ${p}`),
    ]);
}

export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (typeof v === "object" && v !== null) {
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => compare(a, b))
          .map(([k, x]) => [k, sort(x)]),
      );
    }
    return v;
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

function isDirectory(path: string): boolean {
  return statOrUndefined(path)?.isDirectory() ?? false;
}

function statOrUndefined(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function fileState(path: string): Buffer | "missing" | "not-a-file" {
  const stat = statOrUndefined(path);
  if (!stat) return "missing";
  return stat.isFile() ? readFileSync(path) : "not-a-file";
}

function writeNew(path: string, bytes: Uint8Array, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes, { mode });
}

function writeFileAtomic(path: string, bytes: Uint8Array, mode: number): void {
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, bytes, { mode });
  renameSync(temp, path);
}

function copyInto(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

/** Remove directories that removing the given files emptied, never `root` itself. */
function pruneEmpty(root: string, paths: readonly string[]): void {
  const dirs = new Set<string>();
  for (const path of paths) for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) dirs.add(dir);
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) tryRmdir(join(root, dir));
}

function tryRmdir(path: string): void {
  try {
    rmdirSync(path);
  } catch {
    // Not empty, or not there: leave it.
  }
}

function packageList(packages: readonly { name: string; version: string; path: string }[]): string {
  return packages.map((p) => `${p.path} ${p.name}@${p.version}`).join("\n");
}
