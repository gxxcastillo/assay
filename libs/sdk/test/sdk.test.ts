import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as contract from "@assay/adapter-contract";
import * as git from "@assay/git";
import * as record from "@assay/record";
import * as records from "@assay/records";
import * as results from "@assay/results";
import * as run from "@assay/run";
import * as sqliteSnapshot from "@assay/sqlite-snapshot";
import * as testing from "@assay/testing";
import * as conformance from "@assay/testing/conformance";
import * as workspace from "@assay/testing/workspace";
import * as sdk from "../src/index";
import * as sdkRecord from "../src/record";
import * as sdkResults from "../src/results";
import * as sdkSqlite from "../src/sqlite";
import * as sdkTesting from "../src/testing";

const root = join(import.meta.dir, "..");
const libs = join(root, "..");

/** Every module specifier, outside this workspace's own source, that loading `file` can reach at run time. */
function externalImports(file: string, seen = new Set<string>()): Set<string> {
  const external = new Set<string>();
  if (seen.has(file)) return external;
  seen.add(file);
  for (const { path } of new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(file, "utf8"))) {
    const target = path.startsWith(".") ? resolveRelative(file, path) : resolveAssay(path);
    if (target === undefined) external.add(path);
    else for (const name of externalImports(target, seen)) external.add(name);
  }
  return external;
}

function resolveRelative(from: string, specifier: string): string | undefined {
  const base = resolve(dirname(from), specifier);
  return [base, `${base}.ts`, join(base, "index.ts")].find(
    (path) => path.endsWith(".ts") && existsSync(path),
  );
}

/** The source file of an `@assay/<package>[/<subpath>]` specifier, from that package's `exports`. */
function resolveAssay(specifier: string): string | undefined {
  const [scope, name, ...subpath] = specifier.split("/");
  if (scope !== "@assay" || name === undefined) return undefined;
  const dir = join(libs, name);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    exports: Record<string, string>;
  };
  const target = manifest.exports[subpath.length === 0 ? "." : `./${subpath.join("/")}`];
  if (target === undefined) throw new Error(`${specifier} is not an export of ${name}`);
  return join(dir, target);
}

describe("@assay/sdk", () => {
  test("the main entry point is exactly the contract, the Git library and the records", () => {
    expect(Object.keys(sdk).sort()).toEqual(
      [...Object.keys(contract), ...Object.keys(git), ...Object.keys(records)].sort(),
    );
    for (const [name, value] of Object.entries({ ...contract, ...git, ...records }))
      expect(({ ...sdk } as Record<string, unknown>)[name]).toBe(value);
  });

  test("the contract, the Git library and the records share no name", () => {
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const [from, exports] of Object.entries({ contract, git, records })) {
      for (const name of Object.keys(exports)) {
        const earlier = seen.get(name);
        if (earlier !== undefined) clashes.push(`${name}: ${earlier} and ${from}`);
        seen.set(name, from);
      }
    }
    expect(clashes).toEqual([]);
  });

  test("the sqlite entry point is exactly the snapshot library's exports", () => {
    expect(Object.keys(sdkSqlite).sort()).toEqual(Object.keys(sqliteSnapshot).sort());
    for (const [name, value] of Object.entries(sqliteSnapshot))
      expect(({ ...sdkSqlite } as Record<string, unknown>)[name]).toBe(value);
  });

  test("the sqlite entry point shares no name with the main entry point", () => {
    const names = new Set(Object.keys(sdk));
    expect(Object.keys(sdkSqlite).filter((name) => names.has(name))).toEqual([]);
  });

  test("the record entry point is exactly the record library's exports", () => {
    expect(Object.keys(sdkRecord).sort()).toEqual(Object.keys(record).sort());
    for (const [name, value] of Object.entries(record))
      expect(({ ...sdkRecord } as Record<string, unknown>)[name]).toBe(value);
  });

  test("the record entry point shares no name with the main, sqlite or testing entry points", () => {
    const others = new Set([...Object.keys(sdk), ...Object.keys(sdkSqlite), ...Object.keys(sdkTesting)]);
    expect(Object.keys(sdkRecord).filter((name) => others.has(name))).toEqual([]);
  });

  test("the results entry point is exactly the results library's exports", () => {
    expect(Object.keys(sdkResults).sort()).toEqual(Object.keys(results).sort());
    for (const [name, value] of Object.entries(results))
      expect(({ ...sdkResults } as Record<string, unknown>)[name]).toBe(value);
  });

  test("the results entry point shares no name with the other entry points", () => {
    const others = new Set([sdk, sdkRecord, sdkSqlite, sdkTesting].flatMap((entry) => Object.keys(entry)));
    expect(Object.keys(sdkResults).filter((name) => others.has(name))).toEqual([]);
  });

  test("the main entry point never loads bun:sqlite, bun:test or a consumer's package; the others do, as stated", () => {
    // A consumer's tests may run outside Bun (Vitest), where `bun:*` cannot load, so the main entry point's
    // import chain is checked, not just its own file.
    const main = externalImports(join(root, "src", "index.ts"));
    expect([...main].filter((name) => /^(bun:|@pho\/|@sobremesa\/)/.test(name))).toEqual([]);

    // The check can see through the workspace: the entry points that need `bun:*` do reach it.
    expect(externalImports(join(root, "src", "sqlite.ts"))).toContain("bun:sqlite");
    const recording = externalImports(join(root, "src", "record.ts"));
    expect(recording).toContain("bun:sqlite");
    expect([...recording].filter((name) => /^(bun:test|@pho\/|@sobremesa\/)/.test(name))).toEqual([]);
    expect(externalImports(join(root, "src", "testing.ts"))).toContain("bun:test");
    // An adapter that reads results loads outside Bun too.
    expect(
      [...externalImports(join(root, "src", "results.ts"))].filter((name) => !name.startsWith("node:")),
    ).toEqual([]);
  });

  test("the testing entry point is exactly the testing, conformance, workspace and run exports", () => {
    const expected = { ...testing, ...conformance, ...workspace, ...run };
    expect(Object.keys(sdkTesting).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, value] of Object.entries(expected))
      expect(({ ...sdkTesting } as Record<string, unknown>)[name]).toBe(value);
  });

  test("distinct packages export no clashing name through the testing entry point", () => {
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const [from, exports] of Object.entries({ testing, conformance, workspace, run })) {
      for (const [name, value] of Object.entries(exports)) {
        const earlier = seen.get(name);
        if (
          earlier !== undefined &&
          ({ testing, conformance, workspace, run } as Record<string, Record<string, unknown>>)[earlier]?.[
            name
          ] !== value
        ) {
          clashes.push(`${name}: ${earlier} and ${from}`);
        }
        seen.set(name, earlier ?? from);
      }
    }
    expect(clashes).toEqual([]);
  });

  test("the comparison-policy types do not shadow a name the main entry point already exports", () => {
    const source = readFileSync(join(root, "src", "index.ts"), "utf8");
    const block = /export type \{([^}]*)\} from "@assay\/compare"/.exec(source);
    const types = (block?.[1] ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    expect(types.length).toBeGreaterThan(0);
    const others = ["adapter-contract", "git", "records"]
      .map((lib) => readFileSync(join(libs, lib, "src", "index.ts"), "utf8"))
      .join("\n");
    for (const name of types) expect(new RegExp(`\\b${name}\\b`).test(others)).toBe(false);
  });

  test("the manifest declares every internal package the entry points import", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    const imported = new Set<string>();
    for (const file of ["index.ts", "record.ts", "results.ts", "sqlite.ts", "testing.ts"]) {
      for (const match of readFileSync(join(root, "src", file), "utf8").matchAll(/from "(@assay\/[^"/]+)/g))
        imported.add(match[1] ?? "");
    }
    expect([...imported].sort()).toEqual(Object.keys(manifest.dependencies).sort());
    for (const version of Object.values(manifest.dependencies)) expect(version).toBe("workspace:*");
  });
});
