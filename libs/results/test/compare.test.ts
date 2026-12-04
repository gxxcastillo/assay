import { describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { compare } from "@assay/compare";
import type { ComparisonPolicy, ComparisonReport } from "@assay/compare";
import { inspectRun } from "@assay/inspect";
import { recordId } from "@assay/records";
import type { AssessmentRecord, RecordId } from "@assay/records";
import type { Store } from "@assay/store";
import { useWorkspace } from "@assay/testing/workspace";
import { importResults } from "../src/index";
import { EXAMPLES, copyExample, editManifest } from "./support";
import type { ExampleName } from "./support";

const workspace = useWorkspace("demo");

type Find = (armId: string, label: string) => RecordId<"assessment">;

/** Imports a directory into a store and returns how to find its assessments. */
async function importInto(store: Store, directory: string, name: ExampleName): Promise<Find> {
  const { records } = await importResults(
    { project: "demo", location: directory, importedAt: "2026-04-01T00:00:00Z" },
    EXAMPLES[name],
  );
  store.importRecords(records);
  const assessments = records.filter((r) => r.kind === "assessment") as AssessmentRecord[];
  return (armId, label) => {
    const found = assessments.find((a) => a.armId === armId && a.label === label);
    if (found === undefined) throw new Error(`no assessment ${armId} ${label}`);
    return recordId(found);
  };
}

const flags = (report: ComparisonReport) => report.comparability.flags.map((f) => `${f.code}:${f.severity}`);
const delta = (report: ComparisonReport, name: string) => report.metrics.find((m) => m.name === name);

// The arms of a study differ in configuration by design. A policy says which differences are the
// question being asked; this one accepts none, so nothing here is labelled.
const quiet: ComparisonPolicy = { id: "none", version: "1" };

describe("per-case results", () => {
  test("pair by case across arms, and list which cases changed on which criterion with their evidence", async () => {
    const store = workspace.open();
    const find = await importInto(store, copyExample(workspace, "per-case"), "per-case");
    const report = compare(store, find("model-a/shared", "strict"), find("model-a/independent", "strict"), {
      policy: quiet,
    });

    expect(report.alignment.state).toBe("available");
    // The case id alone is the key: no arm in it, so the two arms line up.
    expect(report.cases.map((c) => [c.caseKey, c.alignment])).toEqual([
      ["q1/w1+w2", "matched"],
      ["q2/w1", "matched"],
      ["q3/w2+w3", "matched"],
    ]);
    const first = report.cases[0];
    expect(first?.inputEquivalence).toBe("established");
    expect(first?.criteria.filter((c) => c.changed).map((c) => c.criterion)).toEqual(["cited"]);
    expect(report.cases[2]).toMatchObject({
      baseline: { status: "assessed" },
      candidate: { status: "failed" },
    });
    expect(report.candidate.coverage.units).toMatchObject({ assessed: 2, unassessed: 1 });
    expect(delta(report, "casesExact")).toMatchObject({ state: "compared", delta: -1 });
    // The evidence behind a case is the saved file it names, followed through the observation.
    const link = first?.candidate?.evidence[0];
    const observation = store.getVersion(link?.observation as RecordId<"observation">);
    expect(observation?.record).toMatchObject({ outputs: [{ role: "answers" }, { role: "readings" }] });
  });

  test("count each observation once, with no calls and nothing reused", async () => {
    const store = workspace.open();
    const find = await importInto(store, copyExample(workspace, "per-case"), "per-case");
    const report = compare(store, find("model-a/shared", "strict"), find("model-a/independent", "strict"));

    expect(report.baseline.execution).toMatchObject({
      origin: "none",
      outcomes: { trials: 3, completed: 3 },
      calls: { calls: 0 },
    });
    expect(report.baseline.coverage.units.reused).toBe(0);
    for (const entry of report.cases) {
      for (const link of entry.baseline?.evidence ?? []) {
        expect(link).toMatchObject({ independent: true, derivedFrom: null, origin: "none" });
      }
    }
    // The warnings the run states, that no calls are shown among them, travel with the comparison.
    expect(report.baseline.run.warnings.map((w) => w.code)).toContain("no_calls_recorded");
    expect(flags(report)).toContain("run_warning:note");
  });

  test("show the evidence files as they are now, and the warning that no calls are shown", async () => {
    const store = workspace.open();
    const directory = copyExample(workspace, "per-case");
    await importInto(store, directory, "per-case");
    const [run] = store.listRuns();
    if (run === undefined) throw new Error("no run");
    const availability = async () => {
      const { artifacts } = await inspectRun(store, run.ref);
      return [...new Set(artifacts.entries.map((a) => `${a.name} ${a.availability}`))].sort();
    };

    expect(await availability()).toEqual([
      "evidence/answers.jsonl referenced",
      "evidence/readings-by-case.jsonl referenced",
    ]);
    appendFileSync(join(directory, "evidence", "answers.jsonl"), "\n");
    expect(await availability()).toContain("evidence/answers.jsonl changed");
    expect(JSON.stringify(await inspectRun(store, run.ref))).toContain("no_calls_recorded");
  });

  test("flag two scoring rules of one arm as different scorers, and still show what changed", async () => {
    const store = workspace.open();
    const find = await importInto(store, copyExample(workspace, "per-case"), "per-case");
    const report = compare(store, find("model-a/shared", "strict"), find("model-a/shared", "lenient"), {
      policy: quiet,
    });

    expect(flags(report)).toContain("evaluator_differs:incomparable");
    expect(delta(report, "casesExact")).toMatchObject({ state: "compared", delta: 1, label: null });
    const changed = report.cases.filter((c) => c.changed);
    expect(changed.map((c) => c.caseKey)).toEqual(["q2/w1"]);
    expect(changed[0]?.criteria.find((c) => c.criterion === "exact")).toMatchObject({
      baseline: { passed: 0, notMet: 1 },
      candidate: { passed: 1, notMet: 0 },
    });
  });

  test("under another context are flagged incomparable, though their deltas are still computed", async () => {
    const store = workspace.open();
    const first = await importInto(store, copyExample(workspace, "per-case"), "per-case");
    const other = copyExample(workspace, "per-case");
    editManifest(other, (m) => {
      m.executionId = "reading-study-20260308T090000Z";
      for (const a of m.assessments) a.settings.context.requirement = "inferred";
    });
    const second = await importInto(store, other, "per-case");
    const report = compare(store, first("model-a/shared", "strict"), second("model-a/shared", "strict"));

    expect(flags(report)).toContain("context_differs:incomparable");
    expect(report.comparability.status).toBe("incomparable");
    expect(delta(report, "casesExact")).toMatchObject({ state: "compared", delta: 0, label: null });
  });

  test("under another dataset or expectation version are flagged incomplete, not incomparable", async () => {
    const store = workspace.open();
    const first = await importInto(store, copyExample(workspace, "per-case"), "per-case");
    const other = copyExample(workspace, "per-case");
    editManifest(other, (m) => {
      m.executionId = "reading-study-20260308T090000Z";
      m.dataset.value.digest = `sha256:${"0".repeat(64)}`;
      for (const a of m.assessments) a.expectationVersion.value = "questions-v2";
    });
    const second = await importInto(store, other, "per-case");
    const report = compare(store, first("model-a/shared", "strict"), second("model-a/shared", "strict"));

    expect(flags(report)).toContain("dataset_differs:incomplete");
    expect(flags(report)).toContain("expectation_version_differs:incomplete");
    expect(report.comparability.status).toBe("incomplete");
    expect(delta(report, "casesExact")).toMatchObject({ state: "compared", delta: 0 });
  });
});

describe("totals only", () => {
  test("compare predictors over one population, with deltas and no per-case alignment", async () => {
    const store = workspace.open();
    const find = await importInto(store, copyExample(workspace, "aggregate-only"), "aggregate-only");
    const report = compare(store, find("nearest-neighbour", "locked-eval"), find("logistic", "locked-eval"));

    expect(report.alignment.state).toBe("unavailable");
    expect(delta(report, "correct")).toMatchObject({ state: "compared", delta: 3 });
    expect(report.baseline.coverage.units.expected.state).toBe("missing");
  });

  test("withhold the delta of a value one side could not compute", async () => {
    const store = workspace.open();
    const find = await importInto(store, copyExample(workspace, "aggregate-only"), "aggregate-only");
    const report = compare(store, find("always-keep", "locked-eval"), find("logistic", "locked-eval"));

    expect(delta(report, "rankingAuc")).toMatchObject({ state: "withheld", delta: null });
  });

  type Loose = Parameters<Parameters<typeof editManifest>[1]>[0];
  const eachAssessment = (change: (assessment: Loose) => void) => (manifest: Loose) => {
    for (const assessment of manifest.assessments) change(assessment);
  };
  const changes: [string, (manifest: Loose) => void][] = [
    ["labels", eachAssessment((a) => (a.expectationVersion.value = "panel-labels-v3"))],
    ["dataset", (m) => (m.dataset.value.digest = `sha256:${"0".repeat(64)}`)],
    ["population", eachAssessment((a) => (a.settings.context.items = 90))],
    ["split", eachAssessment((a) => (a.settings.protocol.folds = "random halves"))],
  ];

  test.each(changes)("withhold every delta when the %s changed", async (_what, change) => {
    const store = workspace.open();
    const first = await importInto(store, copyExample(workspace, "aggregate-only"), "aggregate-only");
    const other = copyExample(workspace, "aggregate-only");
    editManifest(other, (m) => {
      m.executionId = "tasting-20260322T140000Z";
      change(m);
    });
    const second = await importInto(store, other, "aggregate-only");
    const report = compare(store, first("logistic", "locked-eval"), second("logistic", "locked-eval"));

    expect(report.comparability.status).toBe("incomparable");
    expect(report.metrics.length).toBeGreaterThan(0);
    for (const metric of report.metrics) expect(metric).toMatchObject({ state: "withheld", delta: null });
  });

  test("compare two executions that state the same context", async () => {
    const store = workspace.open();
    const first = await importInto(store, copyExample(workspace, "aggregate-only"), "aggregate-only");
    const other = copyExample(workspace, "aggregate-only");
    editManifest(other, (m) => (m.executionId = "tasting-20260322T140000Z"));
    const second = await importInto(store, other, "aggregate-only");
    const report = compare(store, first("logistic", "locked-eval"), second("logistic", "locked-eval"));

    expect(delta(report, "correct")).toMatchObject({ state: "compared", delta: 0 });
  });
});
