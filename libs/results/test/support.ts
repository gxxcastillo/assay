import { createHash } from "node:crypto";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT_VERSION, defineAdapter } from "@assay/adapter-contract";
import type { Adapter } from "@assay/adapter-contract";
import type { useWorkspace } from "@assay/testing/workspace";
import { readingStudy, tastingTest } from "../examples/declarations";
import {
  RESULTS_FILE,
  RESULTS_FORMAT_VERSION,
  ResultsFormatError,
  importResults,
  readResults,
  resultsMetrics,
} from "../src/index";
import type { ResultsDeclaration, ResultsIssue } from "../src/index";

export const EXAMPLES = {
  "per-case": readingStudy,
  "aggregate-only": tastingTest,
} as const;
export type ExampleName = keyof typeof EXAMPLES;

type Workspace = ReturnType<typeof useWorkspace>;

/** A writable copy of a checked-in example in a fresh temp directory. */
export function copyExample(workspace: Workspace, name: ExampleName): string {
  const directory = join(workspace.directory(), name);
  cpSync(join(import.meta.dir, "..", "examples", name), directory, { recursive: true });
  return directory;
}

// biome-ignore lint/suspicious/noExplicitAny: tests write sources the types would refuse
type Loose = any;

export function readManifest(directory: string): Loose {
  return JSON.parse(readFileSync(join(directory, RESULTS_FILE), "utf8"));
}

export function editManifest(directory: string, edit: (manifest: Loose) => void): void {
  const manifest = readManifest(directory);
  edit(manifest);
  writeFileSync(join(directory, RESULTS_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
}

export const listing = (directory: string, path: string) => {
  const bytes = readFileSync(join(directory, path));
  return { path, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length };
};

/** Rewrites the per-case lines and relists the file, as a producer that wrote them would. */
export function editCases(directory: string, edit: (rows: Loose[]) => void): void {
  const rows = readFileSync(join(directory, "cases.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
  edit(rows);
  writeFileSync(join(directory, "cases.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  editManifest(directory, (manifest) => {
    manifest.cases = listing(directory, "cases.jsonl");
  });
}

/** The refusal of a source: its message and its issues. Fails the test if the source is accepted. */
export async function refusal(
  directory: string,
  declaration: ResultsDeclaration,
): Promise<{ readonly message: string; readonly issues: readonly ResultsIssue[] }> {
  try {
    await readResults(directory, declaration);
  } catch (error) {
    if (error instanceof ResultsFormatError) return error;
    throw error;
  }
  throw new Error("the source was accepted");
}

/** The smallest adapter over a declaration: what a project writes around the library. */
export function exampleAdapter(declaration: ResultsDeclaration): Adapter {
  const cases = Object.values(declaration.protocols)[0];
  if (cases === undefined) throw new Error("the declaration has no protocol");
  return defineAdapter({
    name: declaration.adapter.name,
    version: declaration.adapter.version,
    contractVersion: CONTRACT_VERSION,
    system: declaration.adapter.system,
    sourceVersions: [RESULTS_FORMAT_VERSION],
    capabilities: {
      operations: { import: { canSpend: false } },
      origins: ["live"],
      capture: "end_of_run",
      scenarioDigestCovers: cases.scenarioDigestCovers,
    },
    metrics: resultsMetrics(declaration),
    import: (request) => importResults(request, declaration),
  });
}
