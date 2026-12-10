import { describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SourceFormatError } from "@assay/adapter-contract";
import { useWorkspace } from "@assay/testing/workspace";
import { readingStudy } from "../examples/declarations";
import { RESULTS_FILE, ResultsFormatError, checkResultsManifest, readResults } from "../src/index";
import type { ResultsDeclaration, ResultsIssue } from "../src/index";
import { copyExample, editManifest } from "./support";

// The check a producer can run before an adapter accepts its protocol: the manifest's version and
// schema only. What it leaves out, an import still refuses.

const workspace = useWorkspace("results");
const perCase = (): string => copyExample(workspace, "per-case");

function refused(location: string): ResultsFormatError {
  try {
    checkResultsManifest(location);
  } catch (error) {
    if (error instanceof ResultsFormatError) return error;
    throw error;
  }
  throw new Error("the manifest was accepted");
}
const issuesOf = (location: string): readonly ResultsIssue[] => refused(location).issues;

describe("checking a manifest", () => {
  test("takes the directory or the manifest, and any protocol", () => {
    const directory = perCase();
    editManifest(directory, (m) => (m.protocol.name = "not-yet-declared"));

    expect(() => checkResultsManifest(directory)).not.toThrow();
    expect(() => checkResultsManifest(join(directory, RESULTS_FILE))).not.toThrow();
  });

  test("leaves arm references and listed files to the import", async () => {
    const directory = perCase();
    editManifest(directory, (m) => (m.assessments[0].armId = "no-such-arm"));
    rmSync(join(directory, "evidence"), { recursive: true });
    rmSync(join(directory, "cases.jsonl"));

    expect(() => checkResultsManifest(directory)).not.toThrow();
    await expect(readResults(directory, readingStudy)).rejects.toBeInstanceOf(ResultsFormatError);
  });

  for (const [what, source] of [
    ["another version beside invalid fields", { formatVersion: "private-version/9", arms: "x" }],
    ["no version", { arms: "x" }],
    ["a value that is not an object", ["private-version/9"]],
  ] as const) {
    test(`reports only the version for ${what}`, () => {
      const directory = perCase();
      writeFileSync(join(directory, RESULTS_FILE), JSON.stringify(source));

      const error = refused(directory);
      expect(error).toBeInstanceOf(SourceFormatError);
      expect(error.issues).toEqual([{ path: "formatVersion", code: "unsupported_version" }]);
      expect(error.message).toContain("the supported version is research-results/1");
      expect(error.message).not.toContain("private-version");
    });
  }

  test("refuses a missing, nonregular or linked manifest", () => {
    const missing = workspace.directory();
    expect(issuesOf(missing)).toEqual([{ path: "", code: "unreadable_file" }]);
    expect(issuesOf(join(missing, RESULTS_FILE))).toEqual([{ path: "", code: "unreadable_file" }]);

    const nonregular = workspace.directory();
    mkdirSync(join(nonregular, RESULTS_FILE));
    expect(issuesOf(nonregular)).toEqual([{ path: "", code: "unsafe_path" }]);

    const linked = perCase();
    renameSync(join(linked, RESULTS_FILE), join(linked, "real.json"));
    symlinkSync(join(linked, "real.json"), join(linked, RESULTS_FILE));
    expect(issuesOf(linked)).toEqual([{ path: "", code: "unsafe_path" }]);
    expect(issuesOf(join(linked, RESULTS_FILE))).toEqual([{ path: "", code: "unsafe_path" }]);
  });

  test("an import judges the declaration after the version and before the schema", async () => {
    const directory = perCase();
    editManifest(directory, (m) => (m.arms = "x"));
    const protocol = readingStudy.protocols["reading-study"];
    if (protocol === undefined) throw new Error("the example lost its protocol");
    const malformed: ResultsDeclaration = {
      ...readingStudy,
      protocols: {
        first: protocol,
        second: {
          ...protocol,
          metrics: protocol.metrics.map((metric) => ({ ...metric, direction: "not_directional" })),
        },
      },
    };

    await expect(readResults(directory, malformed)).rejects.toThrow("two different meanings");
    expect(issuesOf(directory)).toEqual([{ path: "arms", code: "invalid_type" }]);
  });
});
