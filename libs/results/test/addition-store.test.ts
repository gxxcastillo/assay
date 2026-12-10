import { describe, expect, test } from "bun:test";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compare } from "@assay/compare";
import { inspectAssessmentEvidence } from "@assay/inspect";
import { additionArtifactName, recordId } from "@assay/records";
import type { AnyRecord, AssessmentRecord, RecordId } from "@assay/records";
import type { ImportReport, Store } from "@assay/store";
import { useWorkspace } from "@assay/testing/workspace";
import { importResults } from "../src/index";
import { EXAMPLES, copyExample, editCases, editManifest, listing } from "./support";
import type { ExampleName } from "./support";

const workspace = useWorkspace("demo");

type Loose = Parameters<Parameters<typeof editManifest>[1]>[0];

async function importInto(store: Store, directory: string, name: ExampleName = "per-case") {
  const { records } = await importResults(
    { project: "demo", location: directory, importedAt: "2026-04-01T00:00:00Z" },
    EXAMPLES[name],
  );
  const report: ImportReport = store.importRecords(records);
  const assessment = (armId: string, label: string) => {
    const found = records.find((r) => r.kind === "assessment" && r.armId === armId && r.label === label);
    if (found === undefined) throw new Error(`no assessment ${armId} ${label}`);
    return { id: recordId(found) as RecordId<"assessment">, record: found as AssessmentRecord };
  };
  return { records, report, assessment };
}

const idsOf = (records: readonly AnyRecord[], ...kinds: AnyRecord["kind"][]) =>
  records.filter((r) => kinds.includes(r.kind)).map((r) => recordId(r));

const conflictKinds = (report: ImportReport) =>
  report.outcomes
    .filter((o) => o.result === "conflict")
    .map((o) => o.kind)
    .sort();

const OUTPUTS = [0, 1, 2, 3, 4, 5].map((index) => `evidence/case-${index}.txt`);
const JUDGMENTS = "evidence/judgments.jsonl";

/** An invented per-case study that wrote its results as it ran, with one saved output per trial. */
function baseDirectory(): string {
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
function additionDirectory(base: string, addition = "judge-reading"): string {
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
function rewrite(directory: string, path: string, text: string): void {
  writeFileSync(join(directory, path), text);
  editManifest(directory, (manifest) => {
    const at = manifest.artifacts.findIndex((a: { path: string }) => a.path === path);
    manifest.artifacts[at] = { role: manifest.artifacts[at].role, ...listing(directory, path) };
  });
}

describe("importing an addition to per-case results", () => {
  test("adds its scoring without conflicts to the same run and observations", async () => {
    const store = workspace.open();
    const directory = baseDirectory();
    const base = await importInto(store, directory);
    expect(base.report.conflicts).toBe(0);
    const before = store.counts();
    const added = await importInto(store, additionDirectory(directory));

    expect(added.report.conflicts).toBe(0);
    expect(idsOf(added.records, "run", "observation")).toEqual(idsOf(base.records, "run", "observation"));
    const repeated = added.report.outcomes.filter((o) => o.result === "unchanged").map((o) => o.kind);
    expect(repeated.filter((kind) => kind === "run")).toHaveLength(1);
    expect(repeated.filter((kind) => kind === "observation")).toHaveLength(6);
    // The six trial outputs are the versions already stored.
    expect(repeated.filter((kind) => kind === "artifact")).toHaveLength(OUTPUTS.length);
    expect(store.counts().observation).toEqual(before.observation);
    expect(store.listAssessments().length).toBe(4 + 2);

    const shared = added.assessment("model-a/shared", "judge");
    const strict = base.assessment("model-a/shared", "strict");
    expect(shared.record.members.map((m) => m.trial)).toEqual(strict.record.members.map((m) => m.trial));
    expect(shared.record.members.map((m) => m.basis)).toEqual(["original", "original", "original"]);
    const evaluations = idsOf(added.records, "evaluation") as string[];
    expect(shared.record.members.every((m) => evaluations.includes(m.evaluation))).toBe(true);
    const outputs = await inspectAssessmentEvidence(store, shared.id);
    expect(outputs.artifacts.entries.map((e) => e.name).sort()).toEqual(OUTPUTS.slice(0, 3));
    expect(outputs.sharedArtifacts.entries.map((e) => e.name).sort()).toEqual(
      ["cases.jsonl", JUDGMENTS, "research-results.json"]
        .map((path) => additionArtifactName("judge-reading", path))
        .sort(),
    );

    const report = compare(store, strict.id, shared.id);
    expect(report.alignment.state).toBe("available");
    expect(report.cases.map((c) => c.alignment)).toEqual(["matched", "matched", "matched"]);
    expect(report.comparability.flags.map((f) => f.code)).toContain("evaluator_differs");
    expect(report.metrics.find((m) => m.name === "casesExact")).toMatchObject({
      state: "compared",
      delta: 0,
    });
  });

  test("is a no-op when either directory is imported again where it was", async () => {
    const store = workspace.open();
    const directory = baseDirectory();
    const addition = additionDirectory(directory);
    await importInto(store, directory);
    await importInto(store, addition);

    for (const location of [directory, addition]) {
      const { report } = await importInto(store, location);
      expect(report).toMatchObject({ stored: 0, conflicts: 0, importId: undefined });
    }
  });

  test("stores the same evidence versions in the other order", async () => {
    const directory = baseDirectory();
    const addition = additionDirectory(directory);
    const forward = workspace.open();
    const base = await importInto(forward, directory);
    const added = await importInto(forward, addition);
    const reverse = workspace.open();
    expect((await importInto(reverse, addition)).report.conflicts).toBe(0);
    expect((await importInto(reverse, directory)).report.conflicts).toBe(0);

    expect(reverse.counts()).toEqual(forward.counts());
    for (const record of [...base.records, ...added.records]) {
      expect(reverse.getVersion(recordId(record))).toBeDefined();
    }
  });

  test("records only a new location when it is imported from another place", async () => {
    const store = workspace.open();
    const directory = baseDirectory();
    const addition = additionDirectory(directory);
    await importInto(store, directory);
    const first = await importInto(store, addition);
    const before = store.counts();
    const moved = join(workspace.directory(), "moved");
    cpSync(addition, moved, { recursive: true });
    const again = await importInto(store, moved);

    expect(again.report).toMatchObject({ stored: 0, conflicts: 0 });
    expect(again.report.importId).toBeDefined();
    expect(idsOf(again.records, ...KINDS)).toEqual(idsOf(first.records, ...KINDS));
    expect(store.counts()).toEqual(before);
    const [source] = idsOf(again.records, "source");
    expect(store.getVersion(source as RecordId)?.locations).toHaveLength(2);
  });
});

const KINDS = ["source", "run", "artifact", "observation", "evaluation", "assessment"] as const;

describe("importing an addition to totals", () => {
  /** A second scoring of the same population: the same comparison inputs, one more correct for each. */
  function totalsAddition(): string {
    const directory = copyExample(workspace, "aggregate-only");
    rmSync(join(directory, "evidence/evaluate.py.txt"));
    rmSync(join(directory, "evidence/report.txt"));
    writeFileSync(join(directory, JUDGMENTS), "invented recount\n");
    editManifest(directory, (manifest) => {
      manifest.addition = "recount";
      manifest.artifacts = [{ role: "judgments", ...listing(directory, JUDGMENTS) }];
      for (const assessment of manifest.assessments) {
        assessment.scoring = "recount";
        assessment.evaluator = { ...assessment.evaluator, id: "tasting-recount" };
        const correct = assessment.metrics.find((m: { name: string }) => m.name === "correct");
        correct.value.value += 1;
      }
    });
    return directory;
  }

  test("adds aggregates without conflicts or observations, comparable with the earlier ones", async () => {
    const store = workspace.open();
    const base = await importInto(store, copyExample(workspace, "aggregate-only"), "aggregate-only");
    const added = await importInto(store, totalsAddition(), "aggregate-only");

    expect(added.report.conflicts).toBe(0);
    expect(idsOf(added.records, "run")).toEqual(idsOf(base.records, "run"));
    expect(store.listRuns()).toHaveLength(1);
    expect(store.listObservations({})).toEqual([]);
    expect(idsOf(added.records, "observation", "evaluation")).toEqual([]);
    const recount = added.assessment("logistic", "recount");
    expect(recount.record.members).toEqual([]);

    const report = compare(store, base.assessment("logistic", "locked-eval").id, recount.id);
    expect(report.alignment.state).toBe("unavailable");
    expect(report.comparability.flags.map((f) => f.code)).toEqual(
      expect.not.arrayContaining(["dataset_differs", "context_differs", "expectation_version_differs"]),
    );
    expect(report.metrics.find((m) => m.name === "correct")).toMatchObject({
      state: "compared",
      delta: 1,
    });
  });

  test("of per-case results reports the run as a conflict, since it holds no cases", async () => {
    const store = workspace.open();
    const directory = baseDirectory();
    await importInto(store, directory);
    const addition = additionDirectory(directory);
    editManifest(addition, (manifest) => {
      delete manifest.cases;
      for (const assessment of manifest.assessments) delete assessment.expectedCases;
    });
    const { report } = await importInto(store, addition);

    expect(conflictKinds(report)).toEqual(["run"]);
  });
});

describe("what an addition still reports as a conflict", () => {
  /** A store holding the study and its first addition, and the study's directory. */
  async function recorded() {
    const store = workspace.open();
    const directory = baseDirectory();
    await importInto(store, directory);
    const addition = additionDirectory(directory);
    await importInto(store, addition);
    return { store, directory, addition };
  }

  test("other verdicts under a scoring already recorded", async () => {
    const { store, directory } = await recorded();
    const corrected = additionDirectory(directory, "judge-correction");
    editCases(corrected, (rows) => {
      rows[0].verdicts[0].criteria[1].state = "failed";
    });
    editManifest(corrected, (manifest) => {
      const metric = manifest.assessments[0].metrics.find((m: { name: string }) => m.name === "casesCited");
      metric.value.value -= 1;
    });
    const { report } = await importInto(store, corrected);

    expect(conflictKinds(report)).toEqual(["assessment", "evaluation"]);
  });

  test("other bytes in a trial's output", async () => {
    const { store, directory } = await recorded();
    const changed = additionDirectory(directory, "second-delivery");
    rewrite(changed, OUTPUTS[0] as string, "another answer\n");
    const kinds = conflictKinds((await importInto(store, changed)).report);

    expect(kinds).toContain("artifact");
    expect(kinds).toContain("observation");
  });

  test("a case that points to a new output", async () => {
    const { store, directory } = await recorded();
    const changed = additionDirectory(directory, "second-delivery");
    writeFileSync(join(changed, "evidence/case-0-again.txt"), "another answer\n");
    editCases(changed, (rows) => {
      rows[0].evidence = ["evidence/case-0-again.txt"];
    });
    editManifest(changed, (manifest) => {
      manifest.artifacts.push({ role: "answer", ...listing(changed, "evidence/case-0-again.txt") });
    });
    const kinds = conflictKinds((await importInto(store, changed)).report);

    expect(kinds).toContain("observation");
    expect(kinds).not.toContain("artifact");
  });

  test("another account of the run", async () => {
    const { store, directory } = await recorded();
    const changed = additionDirectory(directory, "second-delivery");
    editManifest(changed, (manifest) => {
      manifest.question = { state: "known", value: "Another question?" };
    });
    const { report } = await importInto(store, changed);

    expect(conflictKinds(report)).toEqual(["run"]);
  });

  test("other bytes under the same addition name", async () => {
    const { store, addition } = await recorded();
    rewrite(addition, JUDGMENTS, "edited judgments\n");
    const { report } = await importInto(store, addition);

    // The delivery, its manifest and the edited file.
    expect(conflictKinds(report)).toEqual(["artifact", "artifact", "source"]);
  });

  test("an edited manifest of the execution's own results", async () => {
    const { store, directory } = await recorded();
    editManifest(directory, (manifest) => {
      manifest.notes = ["edited afterwards"];
    });
    const { report } = await importInto(store, directory);

    expect(conflictKinds(report)).toEqual(["artifact", "source"]);
  });
});
