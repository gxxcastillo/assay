import { builtinModules } from "node:module";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { PROJECT_CODE_LOADERS, type Allowlist } from "./allowlist";
import { scanImports } from "./imports";
import type { PackageEntry } from "./verify";
import { compare } from "./verify";

// Derive the files a snapshot contains from an allowlist, and fail when the allowlisted code reaches for
// anything outside it. The same function checks a staged or installed snapshot (pass the record's packages
// and root files as the allowlist), so "the copy is complete" and "the source is closed" are one rule.

export class SnapshotError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "SnapshotError";
  }
}

export interface DerivedSet {
  readonly packages: readonly PackageEntry[];
  /** Every file, relative to the root, sorted. */
  readonly files: readonly string[];
  /** `bin` files, relative to the root. */
  readonly bins: readonly string[];
}

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const BUILTINS = new Set(builtinModules);

interface Pkg {
  readonly name: string;
  readonly version: string;
  readonly dir: string; // relative to root
  readonly declared: ReadonlySet<string>;
  readonly exports: ReadonlyMap<string, string>; // export key -> file relative to root
  readonly roots: readonly string[];
  readonly bins: readonly string[];
}

export function deriveFileSet(root: string, allowlist: Allowlist): DerivedSet {
  const problems: string[] = [];
  const packages = allowlist.packages
    .map((dir) => readPackage(root, dir, problems))
    .filter((p) => p !== undefined);
  const byName = new Map<string, Pkg>();
  for (const pkg of packages) {
    if (byName.has(pkg.name)) problems.push(`${pkg.dir}: the package name ${pkg.name} is used twice`);
    byName.set(pkg.name, pkg);
  }

  for (const pkg of packages) {
    const manifest = readJson(join(root, pkg.dir, "package.json"));
    for (const field of DEPENDENCY_FIELDS) {
      const section = manifest?.[field];
      if (typeof section !== "object" || section === null) continue;
      for (const [name, spec] of Object.entries(section)) {
        if (!name.startsWith("@assay/")) continue;
        if (!byName.has(name)) {
          problems.push(
            `${pkg.dir}/package.json: ${field}.${name} is not in the allowlist, so the snapshot would be missing a transitive package`,
          );
        } else if (spec !== "workspace:*") {
          problems.push(
            `${pkg.dir}/package.json: ${field}.${name} is ${JSON.stringify(spec)}, not "workspace:*"`,
          );
        }
      }
    }
  }

  const included = new Set<string>();
  const queue: { file: string; pkg: Pkg | undefined }[] = [];
  const add = (file: string, pkg: Pkg | undefined): void => {
    if (included.has(file)) return;
    included.add(file);
    queue.push({ file, pkg });
  };

  const rootFiles = new Set(allowlist.files);
  for (const file of allowlist.files) {
    if (!isRegularFile(join(root, file)))
      problems.push(`${file}: allowlisted file does not exist or is not a regular file`);
    else add(file, undefined);
  }
  for (const pkg of packages) {
    for (const file of pkg.roots) {
      if (!isRegularFile(join(root, file)))
        problems.push(`${file}: named by ${pkg.name} (exports or bin) but does not exist`);
      else add(file, pkg);
    }
  }

  while (queue.length > 0) {
    const { file, pkg } = queue.shift() as { file: string; pkg: Pkg | undefined };
    if (/(^|\/)test\//.test(file) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) {
      problems.push(`${file}: a test file is reachable from the snapshot's runtime code`);
    }
    if (!CODE.test(file)) continue;
    const scanned = scanImports(file, readFileSync(join(root, file), "utf8"));
    if (!PROJECT_CODE_LOADERS.has(file)) problems.push(...scanned.problems);
    for (const specifier of scanned.specifiers) {
      if (specifier.startsWith(".")) {
        const target = resolveRelative(root, dirname(file), specifier);
        if (target === undefined) {
          problems.push(`${file}: imports "${specifier}", which does not resolve to a file`);
        } else if (pkg === undefined) {
          if (rootFiles.has(target)) add(target, undefined);
          else
            problems.push(
              `${file}: imports "${specifier}", but only built-in modules are allowed outside packages`,
            );
        } else if (target !== pkg.dir && !target.startsWith(`${pkg.dir}/`)) {
          problems.push(
            `${file}: imports "${specifier}", which is outside ${pkg.name}; import a package by name`,
          );
        } else if (target.split("/").includes("node_modules")) {
          problems.push(`${file}: imports "${specifier}", which is inside node_modules`);
        } else if (!isRegularFile(join(root, target))) {
          problems.push(`${file}: imports "${specifier}", which is not a regular file`);
        } else {
          add(target, pkg);
        }
      } else if (specifier.startsWith("/")) {
        problems.push(`${file}: imports the absolute path "${specifier}"`);
      } else if (specifier.startsWith("node:") || specifier.startsWith("bun:") || specifier === "bun") {
        // A built-in module of Node or Bun: named with its prefix, or Bun's own `bun` module.
      } else if (BUILTINS.has(specifier.split("/")[0] as string)) {
        // A bare built-in name (`fs`, `events`). A package that declares a dependency of that name is
        // ambiguous: the import would be a third-party package in one resolver and the built-in in another.
        const name = specifier.split("/")[0] as string;
        if (pkg?.declared.has(name)) {
          problems.push(
            `${file}: imports "${specifier}", which is a Node built-in, but ${pkg.name} also declares a package named ${name} in package.json; a vendored closure may not rely on a third-party package that shadows a built-in. Rename or remove the dependency, or import the built-in as "node:${specifier}"`,
          );
        }
      } else if (pkg === undefined) {
        problems.push(
          `${file}: imports "${specifier}", but only built-in modules are allowed outside packages`,
        );
      } else {
        const parts = specifier.split("/");
        const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
        const subpath = specifier.slice(name.length);
        if (!pkg.declared.has(name)) {
          problems.push(
            `${file}: imports "${specifier}", but ${pkg.name} does not declare ${name} in package.json`,
          );
          continue;
        }
        const target = byName.get(name);
        if (name.startsWith("@assay/") && target === undefined) {
          problems.push(`${file}: imports "${specifier}", and ${name} is not in the allowlist`);
        } else if (target !== undefined) {
          const exported = target.exports.get(`.${subpath}`);
          if (exported === undefined) {
            problems.push(`${file}: imports "${specifier}", but ${name} does not export "${`.${subpath}`}"`);
          } else {
            add(exported, target);
          }
        }
      }
    }
  }

  for (const file of included) {
    const stat = lstatSync(join(root, file));
    if (stat.isSymbolicLink() || !stat.isFile()) problems.push(`${file}: is not a regular file`);
  }

  if (problems.length > 0) throw new SnapshotError([...new Set(problems)].sort(compare));
  return {
    packages: packages
      .map((p) => ({ name: p.name, version: p.version, path: p.dir }))
      .sort((a, b) => compare(a.path, b.path)),
    files: [...included].sort(compare),
    bins: packages.flatMap((p) => p.bins).sort(compare),
  };
}

function readPackage(root: string, dir: string, problems: string[]): Pkg | undefined {
  const manifest = readJson(join(root, dir, "package.json"));
  if (manifest === undefined) {
    problems.push(`${dir}/package.json: missing or not valid JSON`);
    return undefined;
  }
  const { name, version } = manifest;
  if (typeof name !== "string" || typeof version !== "string") {
    problems.push(`${dir}/package.json: needs a name and a version`);
    return undefined;
  }
  if (manifest.private !== true) problems.push(`${dir}/package.json: ${name} must be private`);

  const exportsMap = new Map<string, string>();
  const roots = [`${dir}/package.json`];
  const exported = manifest.exports;
  if (typeof exported === "string") {
    addExport(".", exported);
  } else if (typeof exported === "object" && exported !== null) {
    for (const [key, target] of Object.entries(exported)) {
      if (typeof target === "string") addExport(key, target);
      else
        problems.push(
          `${dir}/package.json: exports "${key}" must be a plain path (conditions are not supported)`,
        );
    }
  }
  function addExport(key: string, target: string): void {
    if (!key.startsWith(".") || key.includes("*") || !target.startsWith("./") || target.includes("*")) {
      problems.push(`${dir}/package.json: exports "${key}" is not a plain "./path" mapping`);
      return;
    }
    const file = normalize(`${dir}/${target}`);
    exportsMap.set(key, file);
    roots.push(file);
  }

  const bins: string[] = [];
  const bin = manifest.bin;
  const binTargets =
    typeof bin === "string" ? [bin] : typeof bin === "object" && bin !== null ? Object.values(bin) : [];
  for (const target of binTargets) {
    if (typeof target !== "string" || !target.startsWith("./")) {
      problems.push(`${dir}/package.json: bin must name "./path" files`);
      continue;
    }
    const file = normalize(`${dir}/${target}`);
    bins.push(file);
    roots.push(file);
  }
  if (exportsMap.size === 0 && bins.length === 0)
    problems.push(`${dir}/package.json: no exports or bin to include`);

  const declared = new Set<string>();
  for (const field of DEPENDENCY_FIELDS) {
    const section = manifest[field];
    if (typeof section === "object" && section !== null)
      for (const dep of Object.keys(section)) declared.add(dep);
  }
  return { name, version, dir, declared, exports: exportsMap, roots, bins };
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function normalize(path: string): string {
  return relative("/", resolve("/", path)).split(sep).join("/");
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveRelative(root: string, fromDir: string, specifier: string): string | undefined {
  const base = normalize(`${fromDir}/${specifier}`);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.js`,
  ];
  if (base.endsWith(".js")) candidates.push(`${base.slice(0, -3)}.ts`);
  return candidates.find(
    (candidate) => existsSync(join(root, candidate)) && isRegularFile(join(root, candidate)),
  );
}
