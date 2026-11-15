// Consumer-side check of a vendored Assay snapshot (`vendor/assay/`). It ships inside the snapshot,
// byte-identical to the upstream file, and runs with Bun alone: no Assay checkout, no install, no
// third-party packages (Bun and Node standard modules only).
//
//   bun vendor/assay/tools/vendor/verify.ts [--root <repo root>] [--vendor <vendor/assay dir>] [<package dir>...]
//
// It reports, and exits 1 on, any of:
//   - a recorded file that is missing or whose digest differs from `UPSTREAM.json`, and any file under
//     `vendor/assay/` that the record does not list (node_modules directories are ignored);
//   - an `@assay/*` dependency, in the vendored manifests, in the repository's workspace packages (found
//     through the root `workspaces` globs), or in any package directory given on the command line, that is
//     not exactly `workspace:*`, that names a package outside the snapshot, or that resolves to a
//     workspace package outside `vendor/assay/`; a vendored package the root `workspaces` do not register;
//   - an `overrides` or `resolutions` entry for an `@assay/*` package;
//   - an installed `node_modules/@assay/*` entry (at the root or in a workspace package) that is not a
//     symbolic link into `vendor/assay/`.
//
// Known limitation: this file is one of the files it checks, so a changed copy of it can report that
// everything is fine. Digest verification of the verifier by itself proves nothing; the protection is
// that the file is committed and reviewed with the rest of the snapshot, and that the same digests are
// re-checked wherever the upstream tool stages a snapshot. `UPSTREAM.json` itself carries no digest, so an
// edit to the record is not detected here either; review it in the diff like any other committed file.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const RECORD_FILE = "UPSTREAM.json";
const SHA256 = /^[0-9a-f]{64}$/;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

export interface PackageEntry {
  readonly name: string;
  readonly version: string;
  /** Directory of the package inside the snapshot, relative to `vendor/assay/` (`libs/store`). */
  readonly path: string;
}

export interface Transformation {
  readonly path: string;
  readonly upstreamSha256: string;
  readonly sha256: string;
  readonly reason: string;
}

export interface GeneratedFile {
  readonly sha256: string;
  readonly parameters: Readonly<Record<string, string>>;
}

export interface UpstreamRecord {
  readonly schema: 1;
  readonly source: { readonly commit: string };
  readonly packages: readonly PackageEntry[];
  /** Digest of each file's upstream bytes. */
  readonly files: Readonly<Record<string, string>>;
  /** Intentional differences from upstream bytes; none are expected. */
  readonly transformations: readonly Transformation[];
  /** Files generated for this consumer; their digests are not upstream digests. */
  readonly generated: Readonly<Record<string, GeneratedFile>>;
  /** Every file the snapshot may replace or delete (not counting `UPSTREAM.json`). */
  readonly owned: readonly string[];
}

export interface Problem {
  readonly kind: "record" | "missing" | "changed" | "unexpected" | "dependency" | "resolution";
  readonly message: string;
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A path usable as an owned-file entry: relative, normalized, forward slashes, nothing that climbs. */
export function isSafeRelativePath(path: unknown): path is string {
  if (typeof path !== "string" || path === "" || path.includes("\\") || path.includes("\0")) return false;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  return path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && part !== "node_modules");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate `UPSTREAM.json`; throws an Error naming the first thing wrong. */
export function parseUpstream(text: string): UpstreamRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`${RECORD_FILE} is not valid JSON (${(error as Error).message})`);
  }
  const bad = (what: string): never => {
    throw new Error(`${RECORD_FILE} is malformed: ${what}`);
  };
  if (!isRecord(raw)) return bad("not an object");
  if (raw.schema !== 1) bad(`schema is ${JSON.stringify(raw.schema)}; this verifier reads schema 1`);
  const source = raw.source;
  if (!isRecord(source) || typeof source.commit !== "string" || !/^[0-9a-f]{40,64}$/.test(source.commit)) {
    bad("source.commit is not a full commit hash");
  }
  const packages = raw.packages;
  if (!Array.isArray(packages)) return bad("packages is not an array");
  for (const entry of packages) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.version !== "string" ||
      !isSafeRelativePath(entry.path)
    ) {
      bad("a packages entry lacks a name, a version, or a safe path");
    }
  }
  const files = raw.files;
  if (!isRecord(files)) return bad("files is not an object");
  for (const [path, digest] of Object.entries(files)) {
    if (
      !isSafeRelativePath(path) ||
      path === RECORD_FILE ||
      typeof digest !== "string" ||
      !SHA256.test(digest)
    ) {
      bad(`files entry ${JSON.stringify(path)} has an unsafe path or a digest that is not sha256 hex`);
    }
  }
  const transformations = raw.transformations;
  if (!Array.isArray(transformations)) return bad("transformations is not an array");
  for (const entry of transformations) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      !Object.hasOwn(files, entry.path) ||
      typeof entry.upstreamSha256 !== "string" ||
      !SHA256.test(entry.upstreamSha256) ||
      typeof entry.sha256 !== "string" ||
      !SHA256.test(entry.sha256) ||
      typeof entry.reason !== "string"
    ) {
      bad("a transformations entry is incomplete or names a file that is not in files");
    }
  }
  const generated = raw.generated;
  if (!isRecord(generated)) return bad("generated is not an object");
  for (const [path, entry] of Object.entries(generated)) {
    if (
      !isSafeRelativePath(path) ||
      path === RECORD_FILE ||
      Object.hasOwn(files, path) ||
      !isRecord(entry) ||
      typeof entry.sha256 !== "string" ||
      !SHA256.test(entry.sha256) ||
      !isRecord(entry.parameters) ||
      !Object.values(entry.parameters).every((v) => typeof v === "string")
    ) {
      bad(`generated entry ${JSON.stringify(path)} is invalid or also listed in files`);
    }
  }
  const owned = raw.owned;
  if (!Array.isArray(owned) || !owned.every(isSafeRelativePath))
    return bad("owned is not a list of safe paths");
  const union = [...Object.keys(files), ...Object.keys(generated)].sort();
  if (owned.length !== union.length || owned.some((path, i) => path !== union[i])) {
    bad("owned is not the sorted union of files and generated");
  }
  return raw as unknown as UpstreamRecord;
}

/** The digest each owned file must have in the consumer: upstream bytes unless a transformation says so. */
export function expectedDigests(record: UpstreamRecord): Map<string, string> {
  const expected = new Map<string, string>();
  for (const [path, digest] of Object.entries(record.files)) expected.set(path, digest);
  for (const t of record.transformations) expected.set(t.path, t.sha256);
  for (const [path, entry] of Object.entries(record.generated)) expected.set(path, entry.sha256);
  return expected;
}

/** Relative paths of every file under a directory, not following links and skipping node_modules. */
export function listFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(join(current, entry.name), rel);
      } else {
        found.push(rel);
      }
    }
  };
  walk(dir, "");
  return found.sort(compare);
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** What differs between the files on disk and the digests the record expects. */
export function verifyDigests(vendorDir: string, record: UpstreamRecord): Problem[] {
  const problems: Problem[] = [];
  const expected = expectedDigests(record);
  for (const [path, digest] of [...expected].sort(([a], [b]) => compare(a, b))) {
    const full = join(vendorDir, path);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(full);
    } catch {
      problems.push({ kind: "missing", message: `${path} is recorded in ${RECORD_FILE} but missing` });
      continue;
    }
    if (!stat.isFile()) {
      problems.push({ kind: "changed", message: `${path} is no longer a regular file` });
    } else if (sha256Hex(readFileSync(full)) !== digest) {
      problems.push({ kind: "changed", message: `${path} differs from its recorded digest` });
    }
  }
  for (const path of listFiles(vendorDir)) {
    if (path !== RECORD_FILE && !expected.has(path)) {
      problems.push({ kind: "unexpected", message: `${path} is not recorded in ${RECORD_FILE}` });
    }
  }
  return problems;
}

export interface VerifyOptions {
  /** The `vendor/assay/` directory. */
  readonly vendorDir: string;
  /** The consumer repository root; when given, workspace registration and installed links are checked. */
  readonly root?: string;
  /** Extra package directories (or package.json files) whose `@assay/*` dependencies are checked. */
  readonly packageDirs?: readonly string[];
}

export interface VerifyResult {
  readonly record: UpstreamRecord | undefined;
  readonly problems: Problem[];
  readonly files: number;
}

export function verifyVendor(options: VerifyOptions): VerifyResult {
  const { vendorDir } = options;
  const recordPath = join(vendorDir, RECORD_FILE);
  if (!existsSync(recordPath)) {
    return {
      record: undefined,
      files: 0,
      problems: [
        { kind: "record", message: `${recordPath} does not exist; this is not a vendored Assay snapshot` },
      ],
    };
  }
  let record: UpstreamRecord;
  try {
    record = parseUpstream(readFileSync(recordPath, "utf8"));
  } catch (error) {
    return { record: undefined, files: 0, problems: [{ kind: "record", message: (error as Error).message }] };
  }

  const problems = verifyDigests(vendorDir, record);
  const vendored = new Set(record.packages.map((p) => p.name));
  const manifests = new Map<string, string>(); // resolved directory -> display name
  const display = (dir: string): string => (options.root ? relative(options.root, dir) || "." : dir);
  for (const pkg of record.packages) manifests.set(resolve(vendorDir, pkg.path), "");

  const workspaceDirs = options.root ? discoverWorkspaces(options.root) : [];
  for (const dir of workspaceDirs) manifests.set(dir, "");
  for (const given of options.packageDirs ?? []) {
    const abs = resolve(given);
    manifests.set(abs.endsWith("package.json") ? dirname(abs) : abs, "");
  }
  const rootManifest = options.root ? readManifest(join(options.root, "package.json")) : undefined;
  if (typeof rootManifest === "string") {
    problems.push({ kind: "resolution", message: `the repository root package.json: ${rootManifest}` });
  } else if (options.root) {
    manifests.set(resolve(options.root), "");
  }

  const bounds = resolve(options.root ?? vendorDir); // what a link: or file: spec may not leave
  const names = new Map<string, string[]>(); // package name -> directories declaring it
  for (const dir of [...manifests.keys()].sort(compare)) {
    const where = `${display(dir)}/package.json`;
    const manifest = readManifest(join(dir, "package.json"));
    if (typeof manifest === "string") {
      problems.push({ kind: "dependency", message: `${where}: ${manifest}` });
      continue;
    }
    if (typeof manifest.name === "string")
      names.set(manifest.name, [...(names.get(manifest.name) ?? []), dir]);
    for (const field of DEPENDENCY_FIELDS) {
      const section = manifest[field];
      if (!isRecord(section)) continue;
      for (const [name, spec] of Object.entries(section)) {
        if (!name.startsWith("@assay/")) {
          const reason = foreignSpecProblem(spec, dir, bounds);
          if (reason !== undefined) {
            problems.push({
              kind: "dependency",
              message: `${where}: ${field}.${name} is ${JSON.stringify(spec)}; ${reason}`,
            });
          }
          continue;
        }
        if (spec !== "workspace:*") {
          problems.push({
            kind: "dependency",
            message: `${where}: ${field}.${name} is ${JSON.stringify(spec)}; it must be "workspace:*" so it can only resolve to the vendored workspace package`,
          });
        } else if (!vendored.has(name)) {
          problems.push({
            kind: "dependency",
            message: `${where}: ${field}.${name} is not a package of the vendored snapshot`,
          });
        }
      }
    }
    for (const field of ["overrides", "resolutions"]) {
      const section = manifest[field];
      if (
        isRecord(section) &&
        Object.keys(section).some((key) => key.startsWith("@assay/") || key.includes("/@assay/"))
      ) {
        problems.push({
          kind: "dependency",
          message: `${where}: ${field} redirects an @assay/* package; remove it`,
        });
      }
    }
  }

  if (options.root) {
    const registered = new Set(workspaceDirs);
    const unregistered = record.packages.filter((pkg) => !registered.has(resolve(vendorDir, pkg.path)));
    if (unregistered.length > 0 && typeof rootManifest !== "string") {
      problems.push({
        kind: "resolution",
        message: `the root package.json "workspaces" do not match ${unregistered.map((p) => p.name).join(", ")}; add vendor/assay/libs/* and vendor/assay/apps/*`,
      });
    }
    for (const [name, dirs] of [...names].sort(([a], [b]) => compare(a, b))) {
      if (!name.startsWith("@assay/")) continue;
      for (const dir of dirs) {
        if (!isInside(vendorDir, dir)) {
          problems.push({
            kind: "resolution",
            message: `workspace package ${name} at ${display(dir)} is outside vendor/assay and would shadow the vendored package`,
          });
        }
      }
    }
    problems.push(...checkInstalledLinks(options.root, vendorDir, [...manifests.keys()], display));
  }
  return { record, problems, files: record.owned.length };
}

function readManifest(path: string): Record<string, unknown> | string {
  if (!existsSync(path)) return "package.json does not exist";
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : "package.json is not an object";
  } catch (error) {
    return `package.json is not valid JSON (${(error as Error).message})`;
  }
}

/** A workspace glob as `Bun.Glob` matches paths: no leading `./`, no trailing `/`, no doubled `/`. */
function normalizeWorkspacePattern(pattern: string): string {
  return pattern
    .trim()
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
}

/** Directories of the workspace packages the root package.json registers (simple `*` and `**` globs). */
function discoverWorkspaces(root: string): string[] {
  const manifest = readManifest(join(root, "package.json"));
  if (typeof manifest === "string") return [];
  const declared = Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : isRecord(manifest.workspaces) && Array.isArray(manifest.workspaces.packages)
      ? manifest.workspaces.packages
      : [];
  const patterns = declared.filter((p): p is string => typeof p === "string");
  const excluded = patterns
    .filter((p) => p.startsWith("!"))
    .map((p) => normalizeWorkspacePattern(p.slice(1)))
    .filter((p) => p !== "")
    .map((p) => new Bun.Glob(`${p}/package.json`));
  const dirs = new Set<string>();
  for (const raw of patterns.filter((p) => !p.startsWith("!"))) {
    const pattern = normalizeWorkspacePattern(raw);
    if (pattern === "") continue;
    const glob = new Bun.Glob(`${pattern}/package.json`);
    for (const match of glob.scanSync({ cwd: root, onlyFiles: true })) {
      if (match.split("/").includes("node_modules") || excluded.some((g) => g.match(match))) continue;
      dirs.add(resolve(root, dirname(match)));
    }
  }
  return [...dirs].sort(compare);
}

/**
 * Why a dependency spec under a name that is not `@assay/*` is not acceptable, if it is not: it must not
 * reach an `@assay/*` package under another name (an `npm:` alias, a URL, a git ref, a link), and a local
 * `link:` or `file:` path must stay inside the repository.
 */
function foreignSpecProblem(spec: unknown, manifestDir: string, bounds: string): string | undefined {
  if (typeof spec !== "string") return undefined;
  if (spec.includes("@assay/")) {
    return 'it refers to an @assay/* package under another name; only "workspace:*" on the @assay/* name itself is allowed';
  }
  const local = /^(?:link:|file:|portal:)/.test(spec) || /^(?:\.{1,2}\/|\/|~\/)/.test(spec);
  if (!local) return undefined;
  let path = spec.replace(/^(?:link:|file:|portal:)/, "");
  if (spec.startsWith("file://")) {
    try {
      path = fileURLToPath(spec);
    } catch {
      return "it is a file URL that is not a local path";
    }
  }
  if (path.startsWith("~/")) return "it points into a home directory, outside the repository";
  if (!isInside(bounds, resolve(manifestDir, path))) return "it resolves to a path outside the repository";
  return undefined;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** `node_modules/@assay/*` under the root and each package directory must link into vendor/assay. */
function checkInstalledLinks(
  root: string,
  vendorDir: string,
  dirs: readonly string[],
  display: (dir: string) => string,
): Problem[] {
  const problems: Problem[] = [];
  const realVendor = realpathSync(vendorDir);
  for (const dir of [...new Set(dirs)].sort(compare)) {
    const scope = join(dir, "node_modules", "@assay");
    if (!existsSync(scope)) continue;
    for (const entry of readdirSync(scope).sort(compare)) {
      const link = join(scope, entry);
      const where = `${display(dir)}/node_modules/@assay/${entry}`;
      if (!lstatSync(link).isSymbolicLink()) {
        problems.push({
          kind: "resolution",
          message: `${where} is an installed copy, not a link into vendor/assay`,
        });
        continue;
      }
      let real: string;
      try {
        real = realpathSync(link);
      } catch {
        problems.push({ kind: "resolution", message: `${where} is a dangling link` });
        continue;
      }
      if (!isInside(realVendor, real) || real === realVendor) {
        problems.push({
          kind: "resolution",
          message: `${where} resolves to ${isInside(realpathSync(root), real) ? relative(realpathSync(root), real) : "a path outside this repository"}, not into vendor/assay`,
        });
      }
    }
  }
  return problems;
}

export function run(argv: readonly string[]): number {
  let vendorDir = resolve(import.meta.dir, "..", "..");
  let root: string | undefined;
  const packageDirs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--vendor" || arg === "--root") {
      const value = argv[++i];
      if (value === undefined) return usage(`${arg} needs a value`);
      if (arg === "--vendor") vendorDir = resolve(value);
      else root = resolve(value);
    } else if (arg === "--help" || arg === "-h") {
      return usage();
    } else if (arg.startsWith("-")) {
      return usage(`unknown option ${arg}`);
    } else {
      packageDirs.push(arg);
    }
  }
  root ??= resolve(vendorDir, "..", "..");

  const result = verifyVendor({ vendorDir, root, packageDirs });
  if (result.problems.length === 0 && result.record) {
    console.log(
      `vendor/assay verified: ${result.files} files match ${RECORD_FILE} (source ${result.record.source.commit.slice(0, 12)}), ` +
        `${result.record.packages.length} packages, every @assay/* dependency is a local workspace`,
    );
    return 0;
  }
  console.error(`vendor verification failed with ${result.problems.length} problem(s):`);
  for (const problem of result.problems) console.error(`  [${problem.kind}] ${problem.message}`);
  console.error(
    "Restore the files from git, or update the snapshot from an Assay checkout (see vendor/assay/README.md).",
  );
  return 1;
}

function usage(error?: string): number {
  if (error) console.error(`error: ${error}`);
  console.error(
    "usage: bun vendor/assay/tools/vendor/verify.ts [--root <repo root>] [--vendor <dir>] [<package dir>...]",
  );
  return error ? 2 : 0;
}

if (import.meta.main) process.exit(run(process.argv.slice(2)));
