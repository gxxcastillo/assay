import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { useWorkspace } from "@assay/testing/workspace";
import { copyExample, editCases, editManifest, listing } from "./support";

// An invented per-case study and the additions to it, as directories a producer would write.

type Workspace = ReturnType<typeof useWorkspace>;
export type Loose = Parameters<Parameters<typeof editManifest>[1]>[0];

export const OUTPUTS = [0, 1, 2, 3, 4, 5].map((index) => `evidence/case-${index}.txt`);
export const JUDGMENTS = "evidence/judgments.jsonl";

/** An invented per-case study that wrote its results as it ran, with one saved output per trial. */
export function baseDirectory(workspace: Workspace): string {
  const directory = copyExample(workspace, "per-case");
  editCases(directory, (rows) => {
    for (const [index, row] of rows.entries()) {
      writeFileSync(join(directory, OUTPUTS[index] as string), `invented answer ${index}\n`);
      row.evidence = [OUTPUTS[index]];
    }
  });
  rmSync(join(directory, "evidence/answers.jsonl"));
  rmSync(join(directory, "evidence/readings-by-case.jsonl"));
  editManifest(directory, (manifest) => {
    manifest.assembled = "at_execution";
    manifest.artifacts = [
      ...manifest.artifacts.filter((a: { path: string }) => /\.py\.txt$/.test(a.path)),
      ...OUTPUTS.map((path) => ({ role: "answer", ...listing(directory, path) })),
    ];
  });
  return directory;
}

/** Replaces the assessments with one per arm under a judge's scoring, scored later. */
const judged = (assessment: Loose): Loose => ({
  ...assessment,
  scoring: "judge",
  evaluator: { id: "reading-study-judge", revision: "1", kind: "ai", model: "invented", prompt: "p1" },
});

/**
 * What a producer writes to add a scoring: the same execution and case rows, the new verdicts, copies
 * of the trial outputs and the judgments, in a directory of its own.
 */
export function additionDirectory(workspace: Workspace, base: string, addition = "judge-reading"): string {
  const directory = join(workspace.directory(), addition);
  cpSync(base, directory, { recursive: true });
  rmSync(join(directory, "evidence/export.py.txt"));
  rmSync(join(directory, "evidence/score.py.txt"));
  writeFileSync(join(directory, JUDGMENTS), "invented judgments\n");
  editCases(directory, (rows) => {
    for (const row of rows) {
      row.verdicts = row.verdicts.slice(0, 1).map((verdict: Loose) => ({
        ...verdict,
        scoring: "judge",
      }));
    }
  });
  editManifest(directory, (manifest) => {
    manifest.addition = addition;
    manifest.assessments = manifest.assessments
      .filter((a: { scoring: string }) => a.scoring === "strict")
      .map(judged);
    manifest.artifacts = [
      ...manifest.artifacts.filter((a: { path: string }) => OUTPUTS.includes(a.path)),
      { role: "judgments", ...listing(directory, JUDGMENTS) },
    ];
  });
  return directory;
}

/** Rewrites one listed file and lists its new digest. */
export function rewrite(directory: string, path: string, text: string): void {
  writeFileSync(join(directory, path), text);
  editManifest(directory, (manifest) => {
    const at = manifest.artifacts.findIndex((a: { path: string }) => a.path === path);
    manifest.artifacts[at] = { role: manifest.artifacts[at].role, ...listing(directory, path) };
  });
}
