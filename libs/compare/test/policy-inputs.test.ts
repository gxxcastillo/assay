import { describe, expect, test } from "bun:test";
import { known } from "@assay/records";
import type { Metric } from "@assay/records";
import { directPopulation } from "@assay/testing";
import type { DirectPopulation } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { compare } from "../src/index";
import type {
  ComparisonPolicy,
  ComparisonReport,
  CriterionContext,
  MetricContext,
  ScorerDifference,
} from "../src/index";
import { assessmentOf, compareDirect, importCorrection, importDirect } from "./support";

// What a policy is handed about the run behind each side. `sameRun` is compare's own rule, decided once:
// one stored run, the same version read on both sides, whichever arms the assessments name; never true
// for a run that is not in the store. The policy sees it in every question it is asked, and each side
// names its run's identity and whether the run was stored. Real SQLite store throughout.

const workspace = useWorkspace("demo");

const rate: Metric = {
  name: "pass_rate",
  unit: known("fraction"),
  direction: "higher_is_better",
  aggregation: "rate",
  value: { state: "computed", value: 0.5 },
};

interface Asked {
  readonly accept: ScorerDifference[];
  readonly metric: MetricContext[];
  readonly criterion: CriterionContext[];
}

/** A policy that accepts, labels, and records everything it is handed. */
function recording(): { policy: ComparisonPolicy; asked: Asked } {
  const asked: Asked = { accept: [], metric: [], criterion: [] };
  const policy: ComparisonPolicy = {
    id: "recorder",
    version: "1",
    acceptScorerDifference: (q) => {
      asked.accept.push(q);
      return { accepted: true, reason: "recorded" };
    },
    metric: (q) => {
      asked.metric.push(q);
      return { direction: "higher_is_better" };
    },
    criterion: (q) => {
      asked.criterion.push(q);
      return { label: "unchanged" };
    },
  };
  return { policy, asked };
}

const passed = () => ({ results: { g: "passed" as const } });

/** A population of one case under `armId` of run `runId`, scored at `commit`. */
const population = (runId: string, armId: string, commit: string): DirectPopulation =>
  directPopulation({ runId, armId, commit, cases: [{ id: "c", trials: [passed()] }], metrics: [rate] });

/**
 * Two assessments, one per arm, of one stored run. The run record lists both arms (the first
 * population states an empty case under the other arm); the scorers differ by commit so that the
 * policy is asked about the difference as well.
 */
function twoArmsOfOneRun(): {
  a: DirectPopulation;
  b: DirectPopulation;
  records: DirectPopulation["records"];
} {
  const a = directPopulation({
    runId: "shared",
    armId: "A0",
    commit: "aaa1111",
    cases: [
      { id: "c", trials: [passed()] },
      { id: "c", armId: "A1", trials: [] },
    ],
    metrics: [rate],
  });
  const b = population("shared", "A1", "bbb2222");
  return { a, b, records: [...a.records, ...b.records.filter((r) => r.kind !== "run")] };
}

function expectAll(asked: Asked, sameRun: boolean): void {
  expect(asked.accept).toHaveLength(1);
  expect(asked.metric).toHaveLength(1);
  expect(asked.criterion).toHaveLength(1);
  expect([asked.accept[0]?.sameRun, asked.metric[0]?.sameRun, asked.criterion[0]?.sameRun]).toEqual([
    sameRun,
    sameRun,
    sameRun,
  ]);
}

/** The run each side carries to the policy is the run the report names. */
function expectRuns(asked: Asked, report: ComparisonReport, stored: boolean): void {
  const sides = [
    [asked.accept[0]?.baseline, asked.accept[0]?.candidate],
    [asked.metric[0]?.baselineSide, asked.metric[0]?.candidateSide],
    [asked.criterion[0]?.baselineSide, asked.criterion[0]?.candidateSide],
  ] as const;
  for (const [baseline, candidate] of sides) {
    expect(baseline?.run).toEqual({ identity: report.baseline.run.identity, stored });
    expect(candidate?.run).toEqual({ identity: report.candidate.run.identity, stored });
  }
}

describe("the run behind each side, as the policy is told", () => {
  test("two arms of one stored run are the same run, in every question", () => {
    const store = workspace.open();
    const { a, b, records } = twoArmsOfOneRun();
    store.importRecords(records);
    const { policy, asked } = recording();
    const report = compareDirect(store, a, b, { policy });

    expect(report.baseline.run.identity).toBe(report.candidate.run.identity);
    expect(report.baseline.run.id).not.toBeNull();
    expect(report.labels.state).toBe("available");
    expectAll(asked, true);
    expectRuns(asked, report, true);
    expect(asked.accept[0]?.differences).toEqual(["scorer_commit"]);
  });

  test("one arm of one stored run against itself is the same run", () => {
    const store = workspace.open();
    const a = population("solo", "A0", "aaa1111");
    importDirect(store, a);
    const { policy, asked } = recording();
    compareDirect(store, a, a, { policy });

    // The scorers are the same, so the policy is asked nothing about them.
    expect(asked.accept).toHaveLength(0);
    expect(asked.metric.map((m) => m.sameRun)).toEqual([true]);
    expect(asked.criterion.map((c) => c.sameRun)).toEqual([true]);
  });

  test("two different runs are not the same run, in every question", () => {
    const store = workspace.open();
    const a = population("first", "A0", "aaa1111");
    const b = population("second", "A0", "bbb2222");
    importDirect(store, a, b);
    const { policy, asked } = recording();
    const report = compareDirect(store, a, b, { policy });

    expect(report.baseline.run.identity).not.toBe(report.candidate.run.identity);
    expectAll(asked, false);
    expectRuns(asked, report, true);
  });

  test("two runs of a real source, scored at different commits, are not the same run", async () => {
    const store = workspace.open();
    const { beforeOriginal, afterOriginal } = await importCorrection(store, workspace.directory());
    const { policy, asked } = recording();
    const report = compare(store, beforeOriginal, afterOriginal, { policy });

    expect(asked.accept).toHaveLength(1);
    expect(asked.accept[0]?.sameRun).toBe(false);
    expect(asked.accept[0]?.baseline.run).toEqual({ identity: report.baseline.run.identity, stored: true });
    expect(asked.accept[0]?.candidate.run).toEqual({ identity: report.candidate.run.identity, stored: true });
    expect(report.baseline.run.identity).not.toBe(report.candidate.run.identity);
  });

  test("two arms of one real run are the same run, whatever the policy is asked", async () => {
    const store = workspace.open();
    const { before, beforeOriginal } = await importCorrection(store, workspace.directory());
    const otherArm = assessmentOf(store, before, "A1-terse", "original");
    const { policy, asked } = recording();
    const report = compare(store, beforeOriginal, otherArm, { policy });

    expect(report.baseline.run.identity).toBe(report.candidate.run.identity);
    expect(report.baseline.run.id).toBe(report.candidate.run.id);
    expect(asked.criterion.length).toBeGreaterThan(0);
    // Every question asked of the policy carries the same fact.
    for (const sameRun of [
      ...asked.accept.map((q) => q.sameRun),
      ...asked.metric.map((q) => q.sameRun),
      ...asked.criterion.map((q) => q.sameRun),
    ]) {
      expect(sameRun).toBe(true);
    }
  });

  test("two assessments of one run that is not stored are not the same run", () => {
    const store = workspace.open();
    const a = population("absent", "A0", "aaa1111");
    const b = population("absent", "A1", "bbb2222");
    for (const p of [a, b]) store.importRecords(p.records.filter((r) => r.kind !== "run"));
    const { policy, asked } = recording();
    const report = compareDirect(store, a, b, { policy });

    expect(report.baseline.run.id).toBeNull();
    expect(report.baseline.run.identity).toBe(report.candidate.run.identity);
    expect(asked.accept).toHaveLength(1);
    expect(asked.accept[0]?.sameRun).toBe(false);
    for (const side of [asked.accept[0]?.baseline, asked.accept[0]?.candidate]) {
      expect(side?.run).toEqual({ identity: report.baseline.run.identity, stored: false });
    }
    // A question that is asked anyway carries the same answer.
    for (const q of [...asked.metric, ...asked.criterion]) expect(q.sameRun).toBe(false);
  });

  test("two different runs that are not stored are not the same run", () => {
    const store = workspace.open();
    const a = population("absent-one", "A0", "aaa1111");
    const b = population("absent-two", "A0", "bbb2222");
    for (const p of [a, b]) store.importRecords(p.records.filter((r) => r.kind !== "run"));
    const { policy, asked } = recording();
    const report = compareDirect(store, a, b, { policy });

    expect(report.baseline.run.identity).not.toBe(report.candidate.run.identity);
    expect(asked.accept.map((q) => q.sameRun)).toEqual([false]);
    expect(asked.accept[0]?.baseline.run.stored).toBe(false);
    expect(asked.accept[0]?.candidate.run.stored).toBe(false);
  });

  test("a policy that reads none of it behaves as before", () => {
    const store = workspace.open();
    const { a, b, records } = twoArmsOfOneRun();
    store.importRecords(records);
    const bare: ComparisonPolicy = {
      id: "bare",
      version: "1",
      acceptScorerDifference: () => ({ accepted: true, reason: "ok" }),
      metric: () => ({ direction: "higher_is_better" }),
      criterion: () => ({ label: "unchanged" }),
    };
    const report = compareDirect(store, a, b, { policy: bare });
    expect(report.labels.state).toBe("available");
    expect(report.metrics[0]?.label).toBe("unchanged");
  });
});
