import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkBoundaries } from "./check";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const MAIN = join(import.meta.dir, "main.ts");

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "assay-boundary-"));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const manifest = (name: string, deps: string[] = []) =>
  JSON.stringify({
    name,
    private: true,
    dependencies: Object.fromEntries(deps.map((d) => [d, "workspace:*"])),
  });

/** A small clean workspace: an app over two libs, one lib depending on the other. */
function cleanWorkspace(): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "fixture", private: true, workspaces: ["apps/*", "libs/*"] }),
    "apps/cli/package.json": manifest("@fx/cli", ["@fx/store", "@fx/records"]),
    "apps/cli/src/main.ts":
      'import { open } from "@fx/store";\nimport type { Rec } from "@fx/records";\nexport const x = open as unknown as Rec;\n',
    "libs/records/package.json": manifest("@fx/records"),
    "libs/records/src/index.ts": 'export { make } from "./make";\n',
    "libs/records/src/make.ts": "export const make = () => 1;\n",
    "libs/store/package.json": manifest("@fx/store", ["@fx/records"]),
    "libs/store/src/index.ts": 'import { make } from "@fx/records";\nexport const open = () => make();\n',
  };
}

function runCli(root: string): { code: number; stderr: string } {
  const result = Bun.spawnSync(["bun", MAIN, root], { stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, stderr: result.stderr.toString() };
}

const rulesOf = (root: string) => checkBoundaries(root).map((v) => v.rule);

describe("a clean workspace", () => {
  test("passes", () => {
    write(scratch, cleanWorkspace());
    expect(checkBoundaries(scratch)).toEqual([]);
    expect(runCli(scratch).code).toBe(0);
  });

  test("includes a copy of this repository's own workspace", () => {
    cpSync(REPO_ROOT, scratch, {
      recursive: true,
      filter: (path) => !/(^|\/)(node_modules|\.git|\.agents)(\/|$)/.test(path.slice(REPO_ROOT.length)),
    });
    expect(checkBoundaries(scratch)).toEqual([]);
  });
});

describe("violations", () => {
  test("a lib importing an app is reported, and the command fails", () => {
    write(scratch, cleanWorkspace());
    write(scratch, {
      "libs/records/src/make.ts": 'import { x } from "@fx/cli";\nexport const make = () => x;\n',
    });
    expect(rulesOf(scratch)).toContain("lib-imports-app");
    const cli = runCli(scratch);
    expect(cli.code).toBe(1);
    expect(cli.stderr).toContain("libs/records/src/make.ts");
  });

  test("the same import written as a relative path is reported", () => {
    write(scratch, cleanWorkspace());
    write(scratch, {
      "libs/records/src/make.ts":
        'export { x } from "../../../apps/cli/src/main";\nexport const make = () => 1;\n',
    });
    expect(rulesOf(scratch)).toEqual(
      expect.arrayContaining(["lib-imports-app", "relative-import-crosses-packages"]),
    );
  });

  test("a type-only import of an app is reported too", () => {
    write(scratch, cleanWorkspace());
    write(scratch, {
      "libs/records/src/make.ts": 'import type { x } from "@fx/cli";\nexport type T = typeof x;\n',
    });
    expect(rulesOf(scratch)).toContain("lib-imports-app");
  });

  test("a lib declaring a dependency on an app is reported", () => {
    write(scratch, cleanWorkspace());
    write(scratch, { "libs/records/package.json": manifest("@fx/records", ["@fx/cli"]) });
    expect(rulesOf(scratch)).toContain("lib-depends-on-app");
  });

  test("a cycle between libs is reported, declared or only in imports", () => {
    write(scratch, cleanWorkspace());
    write(scratch, {
      "libs/records/package.json": manifest("@fx/records", ["@fx/store"]),
      "libs/records/src/make.ts": 'import { open } from "@fx/store";\nexport const make = () => open;\n',
    });
    const violations = checkBoundaries(scratch);
    expect(violations.map((v) => v.rule)).toEqual(["lib-cycle"]);
    expect(violations[0]?.message).toMatch(
      /@fx\/records -> @fx\/store -> @fx\/records|@fx\/store -> @fx\/records -> @fx\/store/,
    );
    expect(runCli(scratch).code).toBe(1);

    // Imports alone, with nothing declared, still form the cycle and also lack declarations.
    write(scratch, {
      "libs/records/package.json": manifest("@fx/records"),
      "libs/store/package.json": manifest("@fx/store"),
    });
    expect(rulesOf(scratch)).toEqual(expect.arrayContaining(["lib-cycle", "undeclared-dependency"]));
  });

  test("importing a workspace package that is not declared is reported", () => {
    write(scratch, cleanWorkspace());
    write(scratch, { "libs/store/package.json": manifest("@fx/store") });
    expect(rulesOf(scratch)).toEqual(["undeclared-dependency"]);
  });

  test("a directory whose name merely starts with two dots is still inside its package", () => {
    write(scratch, cleanWorkspace());
    write(scratch, {
      "libs/records/..odd/use.ts": 'import { open } from "@fx/store";\nexport const y = open;\n',
    });
    expect(rulesOf(scratch)).toContain("undeclared-dependency");
  });

  test("a deliberate lib-to-app import in a copy of this repository's workspace fails", () => {
    cpSync(REPO_ROOT, scratch, {
      recursive: true,
      filter: (path) => !/(^|\/)(node_modules|\.git|\.agents)(\/|$)/.test(path.slice(REPO_ROOT.length)),
    });
    write(scratch, {
      "apps/demo/package.json": manifest("@fx/demo"),
      "apps/demo/src/main.ts": "export const demo = 1;\n",
      "libs/records/src/leak.ts":
        'import { demo } from "../../../apps/demo/src/main";\nexport const leak = demo;\n',
    });
    expect(rulesOf(scratch)).toContain("lib-imports-app");
    expect(runCli(scratch).code).toBe(1);
  });
});
