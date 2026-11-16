import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as contract from "@assay/adapter-contract";
import * as records from "@assay/records";
import * as run from "@assay/run";
import * as testing from "@assay/testing";
import * as conformance from "@assay/testing/conformance";
import * as workspace from "@assay/testing/workspace";
import * as sdk from "../src/index";
import * as sdkTesting from "../src/testing";

const root = join(import.meta.dir, "..");
const libs = join(root, "..");

describe("@assay/sdk", () => {
  test("the main entry point is exactly the contract and the records", () => {
    expect(Object.keys(sdk).sort()).toEqual([...Object.keys(contract), ...Object.keys(records)].sort());
    for (const [name, value] of Object.entries({ ...contract, ...records }))
      expect(({ ...sdk } as Record<string, unknown>)[name]).toBe(value);
  });

  test("the contract and the records share no name", () => {
    const names = new Set(Object.keys(contract));
    expect(Object.keys(records).filter((name) => names.has(name))).toEqual([]);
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
    const others = ["adapter-contract", "records"]
      .map((lib) => readFileSync(join(libs, lib, "src", "index.ts"), "utf8"))
      .join("\n");
    for (const name of types) expect(new RegExp(`\\b${name}\\b`).test(others)).toBe(false);
  });

  test("the manifest declares every internal package the entry points import", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    const imported = new Set<string>();
    for (const file of ["index.ts", "testing.ts"]) {
      for (const match of readFileSync(join(root, "src", file), "utf8").matchAll(/from "(@assay\/[^"/]+)/g))
        imported.add(match[1] ?? "");
    }
    expect([...imported].sort()).toEqual(Object.keys(manifest.dependencies).sort());
    for (const version of Object.values(manifest.dependencies)) expect(version).toBe("workspace:*");
  });
});
