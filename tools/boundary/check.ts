import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// The workspace layout rule: apps import libs; libs never import apps; libs do not form cycles.
// Declared dependencies (package.json) and actual imports (specifiers and relative paths) are both
// checked, so the declared graph cannot drift from the real one.

export type Rule =
  | "lib-depends-on-app"
  | "lib-imports-app"
  | "lib-cycle"
  | "undeclared-dependency"
  | "relative-import-crosses-packages"
  | "invalid-package";

export interface Violation {
  readonly rule: Rule;
  readonly message: string;
}

interface Pkg {
  readonly name: string;
  readonly kind: "app" | "lib";
  readonly dir: string;
  readonly declared: ReadonlySet<string>;
}

const GROUPS = [
  ["apps", "app"],
  ["libs", "lib"],
] as const;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "coverage", ".git"]);

export function checkBoundaries(root: string): Violation[] {
  const violations: Violation[] = [];
  const packages = discover(root, violations);
  const byName = new Map(packages.map((p) => [p.name, p]));
  const libEdges = new Map<string, Set<string>>(
    packages.filter((p) => p.kind === "lib").map((p) => [p.name, new Set()]),
  );

  const addEdge = (from: Pkg, to: Pkg): void => {
    if (from.kind === "lib" && to.kind === "lib" && from !== to) libEdges.get(from.name)?.add(to.name);
  };

  for (const pkg of packages) {
    for (const dep of pkg.declared) {
      const target = byName.get(dep);
      if (!target) continue;
      if (pkg.kind === "lib" && target.kind === "app") {
        violations.push({
          rule: "lib-depends-on-app",
          message: `${pkg.name} (lib) declares a dependency on ${target.name} (app); libs must not depend on apps`,
        });
      }
      addEdge(pkg, target);
    }

    for (const file of sourceFiles(pkg.dir)) {
      const where = relative(root, file).split(sep).join("/");
      for (const specifier of importSpecifiers(readFileSync(file, "utf8"))) {
        const target =
          specifier.startsWith(".") || specifier.startsWith("/")
            ? owner(packages, resolve(dirname(file), specifier))
            : byName.get(packageName(specifier));
        if (!target || target === pkg) continue;

        if (specifier.startsWith(".") || specifier.startsWith("/")) {
          violations.push({
            rule: "relative-import-crosses-packages",
            message: `${where} imports "${specifier}", which is inside ${target.name}; import a package by its name`,
          });
        } else if (!pkg.declared.has(target.name)) {
          violations.push({
            rule: "undeclared-dependency",
            message: `${where} imports ${target.name} but ${pkg.name} does not declare it in package.json`,
          });
        }
        if (pkg.kind === "lib" && target.kind === "app") {
          violations.push({
            rule: "lib-imports-app",
            message: `${where} (lib ${pkg.name}) imports "${specifier}" from app ${target.name}`,
          });
        }
        addEdge(pkg, target);
      }
    }
  }

  for (const cycle of findCycles(libEdges)) {
    violations.push({ rule: "lib-cycle", message: `libs form a cycle: ${cycle.join(" -> ")}` });
  }
  return violations;
}

function discover(root: string, violations: Violation[]): Pkg[] {
  const packages: Pkg[] = [];
  for (const [group, kind] of GROUPS) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir).sort()) {
      const dir = join(groupDir, entry);
      const manifest = join(dir, "package.json");
      if (!statSync(dir).isDirectory() || !existsSync(manifest)) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(manifest, "utf8"));
      } catch {
        violations.push({
          rule: "invalid-package",
          message: `${group}/${entry}/package.json is not valid JSON`,
        });
        continue;
      }
      const record = parsed as Record<string, unknown>;
      if (typeof record.name !== "string" || record.name === "") {
        violations.push({ rule: "invalid-package", message: `${group}/${entry}/package.json has no name` });
        continue;
      }
      const declared = new Set<string>();
      for (const field of DEPENDENCY_FIELDS) {
        const section = record[field];
        if (typeof section === "object" && section !== null) {
          for (const dep of Object.keys(section)) declared.add(dep);
        }
      }
      packages.push({ name: record.name, kind, dir, declared });
    }
  }
  return packages;
}

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) yield* sourceFiles(join(dir, entry.name));
    } else if (SOURCE_FILE.test(entry.name)) {
      yield join(dir, entry.name);
    }
  }
}

function owner(packages: readonly Pkg[], path: string): Pkg | undefined {
  return packages.find((p) => {
    const rel = relative(p.dir, path);
    return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
  });
}

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

// Import forms, including type-only imports and re-exports, which a transpiler would erase.
const STATIC_IMPORT = /\b(?:import|export)\s+(?:[^'"`;]*?\sfrom\s*)?["']([^"']+)["']/g;
const CALL_IMPORT = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;

function importSpecifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const found: string[] = [];
  for (const pattern of [STATIC_IMPORT, CALL_IMPORT]) {
    for (const match of code.matchAll(pattern)) {
      if (match[1] !== undefined) found.push(match[1]);
    }
  }
  return found;
}

function findCycles(edges: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const cycles: string[][] = [];
  const seen = new Set<string>();
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];

  const visit = (node: string): void => {
    state.set(node, "visiting");
    stack.push(node);
    for (const next of [...(edges.get(node) ?? [])].sort()) {
      if (state.get(next) === "visiting") {
        const cycle = stack.slice(stack.indexOf(next));
        const key = [...cycle].sort().join("|");
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push([...cycle, next]);
        }
      } else if (!state.has(next)) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, "done");
  };

  for (const node of [...edges.keys()].sort()) {
    if (!state.has(node)) visit(node);
  }
  return cycles;
}
