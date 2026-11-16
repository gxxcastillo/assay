import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assayAncestors,
  containmentProblems,
  declaredAssayDependencies,
  importIdempotenceProblems,
  installedAssayEntries,
  isInsideOrSame,
  lockfileProblems,
  resolutionProblems,
  trackedNodeModules,
  validateProblems,
  workspacePackageDirs,
} from "./prove-checks";

const GOOD = `{
  "lockfileVersion": 1,
  "workspaces": {
    "vendor/assay/libs/store": {
      "name": "@assay/store",
      "dependencies": {
        "@assay/records": "workspace:*",
      },
    },
  },
  "packages": {
    "@assay/store": ["@assay/store@workspace:vendor/assay/libs/store"],
    "@assay/records": ["@assay/records@workspace:vendor/assay/libs/records"],
    "typescript": ["typescript@7.0.2", "", {}, "sha512-x"],
  },
}
`;

describe("lockfileProblems", () => {
  test("accepts workspace entries under vendor/assay and counts the mentions", () => {
    const result = lockfileProblems(GOOD);
    expect(result.problems).toEqual([]);
    expect(result.mentions).toBe(4);
  });

  test("flags a registry package, a range, a URL, a file path, and a workspace outside the vendor tree", () => {
    const bad = [
      '"@assay/store": ["@assay/store@0.1.0", "", {}, "sha512-x"],',
      '"@assay/records": "^0.1.0",',
      '"@assay/run": ["@assay/run@https://registry.npmjs.org/@assay/run/-/run-0.1.0.tgz"],',
      '"@assay/export": ["@assay/export@file:../assay/libs/export"],',
      '"@assay/compare": ["@assay/compare@workspace:libs/compare"],',
    ].join("\n");
    const { problems } = lockfileProblems(bad);
    expect(problems.length).toBeGreaterThanOrEqual(5);
    for (const name of ["store", "records", "run", "export", "compare"]) {
      expect(problems.some((p) => p.includes(`@assay/${name}`) || p.includes(`/${name}"`))).toBe(true);
    }
  });

  test("a lockfile that never mentions @assay/* reports no mentions", () => {
    expect(lockfileProblems('{ "packages": {} }').mentions).toBe(0);
  });
});

describe("containmentProblems", () => {
  test("only real paths inside vendor/assay of the repository pass", () => {
    const repo = "/work/consumer";
    const problems = containmentProblems(repo, [
      { link: "a", real: "/work/consumer/vendor/assay/libs/store" },
      { link: "b", real: "/work/consumer/libs/store" },
      { link: "c", real: "/work/assay/libs/store" },
      { link: "d", real: "/work/consumer/vendor/assay-other/libs/store" },
    ]);
    expect(problems.map((p) => p.split(" ")[0])).toEqual(["b", "c", "d"]);
  });
});

describe("assayAncestors", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "assay-prove-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("finds an Assay checkout or an installed @assay package above a directory, and nothing else", () => {
    const inner = join(root, "a", "b");
    mkdirSync(inner, { recursive: true });
    expect(assayAncestors(inner).filter((line) => line.startsWith(root))).toEqual([]);

    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "assay" }));
    expect(assayAncestors(inner).filter((line) => line.startsWith(root))).toEqual([
      `${root} is package assay`,
    ]);

    mkdirSync(join(root, "a", "node_modules", "@assay"), { recursive: true });
    expect(assayAncestors(inner).filter((line) => line.startsWith(root)).length).toBe(2);
  });
});

describe("isInsideOrSame", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "assay-prove-")));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("compares real paths: a symlinked alias of the tree counts as the tree, a sibling prefix does not", () => {
    const tree = join(root, "assay");
    mkdirSync(join(tree, "work"), { recursive: true });
    mkdirSync(join(root, "assay-other"), { recursive: true });
    symlinkSync(tree, join(root, "alias"));
    expect(isInsideOrSame(tree, tree)).toBe(true);
    expect(isInsideOrSame(tree, join(tree, "work", "consumer"))).toBe(true);
    expect(isInsideOrSame(join(root, "alias"), join(tree, "work", "consumer"))).toBe(true);
    expect(isInsideOrSame(tree, join(root, "alias", "work", "consumer"))).toBe(true);
    expect(isInsideOrSame(tree, join(root, "assay-other", "consumer"))).toBe(false);
    expect(isInsideOrSame(tree, root)).toBe(false);
  });
});

function manifest(root: string, dir: string, value: unknown): void {
  mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, dir, "package.json"), JSON.stringify(value));
}

describe("workspace packages and installed entries", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "assay-prove-")));
    manifest(root, ".", {
      name: "c",
      workspaces: ["vendor/assay/libs/*", "libs/*"],
      devDependencies: { "@assay/cli": "workspace:*" },
    });
    manifest(root, "vendor/assay/libs/store", {
      name: "@assay/store",
      dependencies: { "@assay/records": "workspace:*", zod: "1" },
    });
    manifest(root, "vendor/assay/libs/records", { name: "@assay/records" });
    manifest(root, "libs/adapter", { name: "a" });
    mkdirSync(join(root, "libs", "not-a-package"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("workspace directories come from the globs, only where a manifest exists, and declared deps are read", () => {
    expect(workspacePackageDirs(root)).toEqual([
      ".",
      "vendor/assay/libs/records",
      "vendor/assay/libs/store",
      "libs/adapter",
    ]);
    expect(declaredAssayDependencies(root, "vendor/assay/libs/store")).toEqual(["@assay/records"]);
    expect(declaredAssayDependencies(root, ".")).toEqual(["@assay/cli"]);
    expect(declaredAssayDependencies(root, "libs/adapter")).toEqual([]);
  });

  test("reports installed links by real path, and a dangling link by name instead of throwing", () => {
    const scope = join(root, "vendor", "assay", "libs", "store", "node_modules", "@assay");
    mkdirSync(scope, { recursive: true });
    symlinkSync(join(root, "vendor", "assay", "libs", "records"), join(scope, "records"));
    symlinkSync(join(root, "vendor", "assay", "libs", "gone"), join(scope, "gone"));
    const { entries, broken } = installedAssayEntries(root, workspacePackageDirs(root));
    expect(entries).toEqual([
      {
        link: "vendor/assay/libs/store/node_modules/@assay/records",
        real: join(root, "vendor", "assay", "libs", "records"),
      },
    ]);
    expect(broken).toHaveLength(1);
    expect(broken[0]).toContain("vendor/assay/libs/store/node_modules/@assay/gone");
    expect(broken[0]).toContain("dangling");
  });

  test("never reads a node_modules that is not in a workspace package directory", () => {
    mkdirSync(join(root, "libs", "not-a-package", "node_modules", "@assay"), { recursive: true });
    symlinkSync(join(root, "nowhere"), join(root, "libs", "not-a-package", "node_modules", "@assay", "x"));
    expect(installedAssayEntries(root, workspacePackageDirs(root))).toEqual({ entries: [], broken: [] });
  });
});

describe("resolutionProblems", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "assay-prove-")));
    mkdirSync(join(root, "vendor", "assay", "libs", "records", "src"), { recursive: true });
    writeFileSync(join(root, "vendor", "assay", "libs", "records", "src", "index.ts"), "");
    mkdirSync(join(root, "elsewhere"), { recursive: true });
    writeFileSync(join(root, "elsewhere", "index.ts"), "");
    symlinkSync(join(root, "elsewhere"), join(root, "vendor", "assay", "libs", "escape"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("a declared dependency must resolve, inside vendor/assay, through links too", () => {
    const inside = join(root, "vendor", "assay", "libs", "records", "src", "index.ts");
    const problems = resolutionProblems(root, [
      { parent: root, spec: "@assay/records", result: inside },
      { parent: join(root, "libs", "a"), spec: "@assay/store", result: "UNRESOLVED Cannot find module" },
      { parent: root, spec: "@assay/cli", result: join(root, "elsewhere", "index.ts") },
      {
        parent: root,
        spec: "@assay/run",
        result: join(root, "vendor", "assay", "libs", "escape", "index.ts"),
      },
      { parent: root, spec: "@assay/gone", result: join(root, "vendor", "assay", "libs", "gone.ts") },
    ]);
    expect(problems).toHaveLength(4);
    expect(problems[0]).toContain("libs/a declares @assay/store but it does not resolve");
    expect(problems[1]).toContain("@assay/cli");
    expect(problems[2]).toContain("@assay/run");
    expect(problems[3]).toContain("@assay/gone");
  });
});

describe("trackedNodeModules", () => {
  test("flags a node_modules path segment at any depth, and not a similarly named file", () => {
    const listing =
      "package.json\nnode_modules/x/a.js\nlibs/a/node_modules/@assay/b\nlibs/my_node_modules.ts\nnode_modules_backup/c\n";
    expect(trackedNodeModules(listing)).toEqual(["node_modules/x/a.js", "libs/a/node_modules/@assay/b"]);
    expect(trackedNodeModules("package.json\nlibs/a.ts\n")).toEqual([]);
  });
});

describe("importIdempotenceProblems", () => {
  const first = { total: 5, stored: 5, unchanged: 0, conflicts: 0, noop: false };
  const second = { total: 5, stored: 0, unchanged: 5, conflicts: 0, noop: true };
  test("a first full store followed by an all-unchanged no-op passes", () => {
    expect(importIdempotenceProblems(first, second)).toEqual([]);
  });
  test("a repeat that stores again, conflicts, or is not a no-op, or a first that stored nothing, fails", () => {
    expect(importIdempotenceProblems(first, { ...second, stored: 1, unchanged: 4 })).toHaveLength(1);
    expect(importIdempotenceProblems(first, { ...second, noop: false })).toHaveLength(1);
    expect(importIdempotenceProblems(first, { ...second, conflicts: 1, unchanged: 4 })).toHaveLength(1);
    expect(
      importIdempotenceProblems({ ...first, stored: 0, total: 0 }, { ...second, total: 0, unchanged: 0 }),
    ).toHaveLength(1);
  });
});

describe("validateProblems", () => {
  const good = [
    "$ bun run vendor:verify && bun run typecheck && bun run test",
    "$ bun vendor/assay/tools/vendor/verify.ts",
    "vendor/assay verified: 13 files match UPSTREAM.json",
    "$ tsc --noEmit -p tsconfig.json",
    "$ bun test libs",
    "bun test v1.3.14",
    "",
    " 12 pass",
    " 0 fail",
    "Ran 12 tests across 1 file.",
    "",
  ].join("\n");

  test("accepts the three steps in order with a silent type check and passing tests", () => {
    expect(validateProblems(good)).toEqual([]);
  });

  test("each missing or out-of-order part is reported", () => {
    expect(validateProblems(good.replace("vendor/assay verified", "nothing"))).not.toEqual([]);
    expect(validateProblems(good.replace("$ tsc --noEmit -p tsconfig.json\n", ""))).not.toEqual([]);
    expect(validateProblems(good.replace(" 12 pass", " 0 pass"))).not.toEqual([]);
    expect(validateProblems(good.replace(" 0 fail", " 1 fail"))).not.toEqual([]);
    expect(
      validateProblems(
        good.replace(
          "$ tsc --noEmit -p tsconfig.json\n",
          "$ tsc --noEmit -p tsconfig.json\nerror TS2322: nope\n",
        ),
      ),
    ).toEqual([expect.stringContaining("type check printed output")]);
    const reordered = [
      "$ bun test libs",
      " 3 pass",
      " 0 fail",
      "$ tsc --noEmit",
      "vendor/assay verified",
    ].join("\n");
    expect(validateProblems(reordered)).toContain("verify, type check, and tests did not run in that order");
  });
});
