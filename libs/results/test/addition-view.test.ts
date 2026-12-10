import { describe, expect, test } from "bun:test";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectAssessmentEvidence, inspectRun, listProject } from "@assay/inspect";
import type { SharedArtifactEntry } from "@assay/inspect";
import { recordId } from "@assay/records";
import type { RecordId } from "@assay/records";
import type { RunRef, Store } from "@assay/store";
import { useWorkspace } from "@assay/testing/workspace";
import { importResults } from "../src/index";
import type { ResultsDeclaration } from "../src/index";
import { JUDGMENTS, OUTPUTS, additionDirectory, baseDirectory, rewrite } from "./addition-support";
import { EXAMPLES, editCases, editManifest, listing } from "./support";

// What the views of a run and of an assessment list, verify and report as conflicting once additions
// have been imported.

const workspace = useWorkspace("demo");

async function importInto(store: Store, directory: string, declaration?: ResultsDeclaration) {
  const { records } = await importResults(
    { project: "demo", location: directory, importedAt: "2026-04-01T00:00:00Z" },
    declaration ?? EXAMPLES["per-case"],
  );
  const report = store.importRecords(records);
  const assessment = (label: string) => {
    const found = records.find((r) => r.kind === "assessment" && r.label === label);
    if (found === undefined) throw new Error(`no assessment ${label}`);
    return recordId(found) as RecordId<"assessment">;
  };
  const run = records.find((r) => r.kind === "run");
  if (run?.kind !== "run") throw new Error("no run");
  return { report, assessment, ref: { suite: run.suite, key: run.key } as RunRef, run: recordId(run) };
}

/** `addition: path` or, for a file that is no addition's, `path`, sorted. */
const filesOf = (entries: readonly SharedArtifactEntry[]) =>
  entries.map((e) => (e.addition === undefined ? e.locator : `${e.addition}: ${e.locator}`)).sort();

const unavailable = (entries: readonly SharedArtifactEntry[]) =>
  filesOf(entries.filter((e) => e.availability !== "referenced"));

const BASE_FILES = [
  "cases.jsonl",
  "evidence/export.py.txt",
  "evidence/score.py.txt",
  "research-results.json",
];
const addedFiles = (addition: string) =>
  ["cases.jsonl", JUDGMENTS, "research-results.json"].map((path) => `${addition}: ${path}`);
const sorted = (...groups: string[][]) => groups.flat().sort();

describe("the files a run with additions shows", () => {
  test("are each verified only where the delivery that brought them was read from", async () => {
    const store = workspace.open();
    const directory = baseDirectory(workspace);
    const first = additionDirectory(workspace, directory);
    const second = additionDirectory(workspace, directory, "second-judge");
    rewrite(second, JUDGMENTS, "other invented judgments\n");
    const base = await importInto(store, directory);
    const added = await importInto(store, first);
    await importInto(store, second);
    const moved = join(workspace.directory(), "moved");
    cpSync(first, moved, { recursive: true });
    await importInto(store, moved);

    const all = sorted(BASE_FILES, addedFiles("judge-reading"), addedFiles("second-judge"));
    const view = async () => (await inspectRun(store, base.ref)).sharedArtifacts.entries;
    expect(filesOf(await view())).toEqual(all);
    expect(unavailable(await view())).toEqual([]);
    expect((await view()).every((e) => e.evidence === "shared_run")).toBe(true);
    // The same path with other bytes is two files, each matched at its own delivery's directory.
    const judgments = (await view()).filter((e) => e.locator === JUDGMENTS);
    expect(new Set(judgments.map((e) => e.contentDigest)).size).toBe(2);

    rmSync(first, { recursive: true });
    expect(unavailable(await view())).toEqual([]);
    rmSync(moved, { recursive: true });
    const after = await view();
    expect(unavailable(after)).toEqual(addedFiles("judge-reading").sort());
    expect(after.filter((e) => e.availability === "missing")).toHaveLength(3);

    const judge = await inspectAssessmentEvidence(store, added.assessment("judge"));
    expect(filesOf(judge.sharedArtifacts.entries)).toEqual(addedFiles("judge-reading").sort());
    expect(judge.sharedArtifacts.counts.missing).toBe(3);
    const strict = await inspectAssessmentEvidence(store, base.assessment("strict"));
    expect(filesOf(strict.sharedArtifacts.entries)).toEqual(BASE_FILES);
    expect(strict.sharedArtifacts.attention).toBe(0);
  });

  test("include the execution's own when it was imported after an addition", async () => {
    const store = workspace.open();
    const directory = baseDirectory(workspace);
    const addition = additionDirectory(workspace, directory);
    const added = await importInto(store, addition);
    const base = await importInto(store, directory);

    const report = await inspectRun(store, base.ref);
    expect(filesOf(report.sharedArtifacts.entries)).toEqual(sorted(BASE_FILES, addedFiles("judge-reading")));
    expect(report.sharedArtifacts.attention).toBe(0);
    const judge = await inspectAssessmentEvidence(store, added.assessment("judge"));
    expect(filesOf(judge.sharedArtifacts.entries)).toEqual(addedFiles("judge-reading").sort());

    rmSync(directory, { recursive: true });
    const after = await inspectRun(store, base.ref);
    expect(unavailable(after.sharedArtifacts.entries)).toEqual(BASE_FILES);
    expect(after.sharedArtifacts.counts.missing).toBe(BASE_FILES.length);
    const strict = await inspectAssessmentEvidence(store, base.assessment("strict"));
    expect(strict.sharedArtifacts.counts.missing).toBe(BASE_FILES.length);
  });

  test("leave out another suite, another run version and every trial output, whatever the arm", async () => {
    const store = workspace.open();
    const directory = baseDirectory(workspace);
    const base = await importInto(store, directory);
    await importInto(store, additionDirectory(workspace, directory));

    // The same execution id in another suite, with an addition of its own.
    const example = EXAMPLES["per-case"];
    const protocol = example.protocols["reading-study"];
    if (protocol === undefined) throw new Error("no protocol");
    const elsewhere = { ...example, protocols: { "reading-study": { ...protocol, suite: "elsewhere" } } };
    const copy = baseDirectory(workspace);
    editManifest(copy, (manifest) => {
      manifest.notes = ["the other suite"];
    });
    const other = await importInto(store, copy, elsewhere);
    await importInto(store, additionDirectory(workspace, copy, "other-suite"), elsewhere);

    // An addition that tells another account of the run, so it sighted only another version.
    const disagreeing = additionDirectory(workspace, directory, "second-delivery");
    editManifest(disagreeing, (manifest) => {
      manifest.question = { state: "known", value: "Another question?" };
    });
    const conflicting = await importInto(store, disagreeing);
    expect(other.ref.suite).not.toBe(base.ref.suite);

    const expected = sorted(BASE_FILES, addedFiles("judge-reading"));
    const whole = await inspectRun(store, base.ref);
    expect(filesOf(whole.sharedArtifacts.entries)).toEqual(expected);
    const arm = await inspectRun(store, base.ref, { armId: "model-a/shared" });
    expect(filesOf(arm.sharedArtifacts.entries)).toEqual(expected);
    expect(arm.sharedArtifacts.entries.some((e) => OUTPUTS.includes(e.locator))).toBe(false);

    const selected = await inspectRun(store, base.ref, { select: { [whole.identity]: conflicting.run } });
    expect(filesOf(selected.sharedArtifacts.entries)).toEqual(addedFiles("second-delivery").sort());

    const elsewhereView = await inspectRun(store, other.ref);
    expect(filesOf(elsewhereView.sharedArtifacts.entries)).toEqual(
      sorted(BASE_FILES, addedFiles("other-suite")),
    );
  });
});

describe("a shared file an addition names as a case's evidence", () => {
  const SCORER = "evidence/score.py.txt";

  for (const order of ["base first", "addition first"] as const) {
    test(`stays in view, ${order}`, async () => {
      const store = workspace.open();
      const directory = baseDirectory(workspace);
      const addition = additionDirectory(workspace, directory);
      cpSync(join(directory, SCORER), join(addition, SCORER));
      editCases(addition, (rows) => {
        rows[0]?.evidence.push(SCORER);
      });
      editManifest(addition, (manifest) => {
        manifest.artifacts.push({ role: "scorer", ...listing(addition, SCORER) });
      });
      const [one, two] = order === "base first" ? [directory, addition] : [addition, directory];
      const first = await importInto(store, one);
      expect((await importInto(store, two)).report.conflicts).toBe(1);

      const run = await inspectRun(store, first.ref);
      const shared = filesOf(run.sharedArtifacts.entries);
      const outputs = run.artifacts.entries.map((e) => e.locator);
      // Shared while the trial version shown does not list it, that trial's output once it does.
      expect(shared.includes(SCORER)).toBe(order === "base first");
      expect(outputs.includes(SCORER)).toBe(order === "addition first");
      expect(shared.filter((path) => OUTPUTS.includes(path))).toEqual([]);
    });
  }
});

describe("an addition imported under another system", () => {
  test("is left out of the run, and labelled in its own assessment with its conflicts", async () => {
    const store = workspace.open();
    const directory = baseDirectory(workspace);
    const addition = additionDirectory(workspace, directory);
    const base = await importInto(store, directory);
    const example = EXAMPLES["per-case"];
    const elsewhere = { ...example, adapter: { ...example.adapter, system: "another-system" } };
    const added = await importInto(store, addition, elsewhere);
    rewrite(addition, JUDGMENTS, "edited judgments\n");
    await importInto(store, addition, elsewhere);

    const run = await inspectRun(store, base.ref);
    expect(filesOf(run.sharedArtifacts.entries)).toEqual(BASE_FILES);
    expect(run.conflicts).toEqual([]);
    expect(listProject(store).runs.map((r) => r.conflicts)).toEqual([0]);
    const judge = await inspectAssessmentEvidence(store, added.assessment("judge"));
    expect(filesOf(judge.sharedArtifacts.entries)).toEqual(addedFiles("judge-reading").sort());
    expect(judge.conflicts.map((c) => c.kind).sort()).toEqual(["artifact", "artifact", "source"]);
  });
});

describe("conflicts in a delivery", () => {
  const kinds = (conflicts: readonly { kind: string }[]) => conflicts.map((c) => c.kind).sort();

  for (const order of ["base first", "addition first"] as const) {
    test(`are the same in the run, the listing and the addition's assessment, ${order}`, async () => {
      const store = workspace.open();
      const directory = baseDirectory(workspace);
      const addition = additionDirectory(workspace, directory);
      const [one, two] = order === "base first" ? [directory, addition] : [addition, directory];
      const deliveries = [await importInto(store, one), await importInto(store, two)] as const;
      const [base, added] = order === "base first" ? deliveries : [deliveries[1], deliveries[0]];

      rewrite(addition, JUDGMENTS, "edited judgments\n");
      expect((await importInto(store, addition)).report.conflicts).toBe(3);

      const run = await inspectRun(store, base.ref);
      expect(kinds(run.conflicts)).toEqual(["artifact", "artifact", "source"]);
      const labels = run.conflicts.map((c) => c.label);
      expect(labels.join("\n")).not.toContain("research-results-addition");
      expect(
        labels.some((label) => label.endsWith(`/ addition judge-reading to ${base.ref.key.runId}`)),
      ).toBe(true);
      expect(labels.some((label) => label.endsWith(`/ addition judge-reading: ${JUDGMENTS}`))).toBe(true);
      expect(listProject(store).runs.map((r) => r.conflicts)).toEqual([3]);
      const judge = await inspectAssessmentEvidence(store, added.assessment("judge"));
      expect(kinds(judge.conflicts)).toEqual(["artifact", "artifact", "source"]);
      expect((await inspectAssessmentEvidence(store, base.assessment("strict"))).conflicts).toEqual([]);

      // An edited manifest of the execution's own results counts too, in either order.
      writeFileSync(join(directory, "evidence/extra.txt"), "extra\n");
      editManifest(directory, (manifest) => {
        manifest.artifacts.push({ role: "notes", ...listing(directory, "evidence/extra.txt") });
      });
      expect((await importInto(store, directory)).report.conflicts).toBe(2);
      expect((await inspectRun(store, base.ref)).conflicts).toHaveLength(5);
      expect(listProject(store).runs.map((r) => r.conflicts)).toEqual([5]);
    });
  }
});
