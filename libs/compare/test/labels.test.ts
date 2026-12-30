import { describe, expect, test } from "bun:test";
import { known } from "@assay/records";
import type { Metric } from "@assay/records";
import { directPopulation } from "@assay/testing";
import type { DirectCase, DirectOptions, DirectPopulation, DirectTrial } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import type { ComparisonPolicy, ComparisonReport } from "../src/index";
import { caseOf, compareDirect, flagCodes, flagsOf, importDirect } from "./support";

// When a label may appear. A label (per case, per criterion, or per aggregate metric) appears only when a
// policy exists, the comparison is not flagged incomparable, the input is known to be the same, and both
// sides were assessed completely and comparably; every withheld label says why. Populations are built
// directly so that each condition holds or fails exactly where the test says, and are imported into a
// real SQLite store.

const workspace = useWorkspace("demo");

/** A policy that would label anything it is asked about: a withheld label is the library's doing, not the policy's. */
const eager: ComparisonPolicy = {
  id: "eager",
  version: "1",
  criterion: ({ baseline, candidate }) => ({
    label:
      candidate.passed > baseline.passed
        ? "improved"
        : candidate.passed < baseline.passed
          ? "regressed"
          : "unchanged",
  }),
  metric: () => ({ direction: "higher_is_better" }),
};

const rate = (value: number): Metric => ({
  name: "pass_rate",
  unit: known("fraction"),
  direction: "higher_is_better",
  aggregation: "rate",
  value: { state: "computed", value },
});

const pass = (): DirectTrial => ({ results: { g: "passed" } });
const fail = (): DirectTrial => ({ results: { g: "failed" } });

function pair(
  base: Partial<DirectOptions> & { cases: readonly DirectCase[] },
  cand: Partial<DirectOptions> & { cases: readonly DirectCase[] },
): { base: DirectPopulation; cand: DirectPopulation } {
  return {
    base: directPopulation({ runId: "base", ...base }),
    cand: directPopulation({ runId: "cand", ...cand }),
  };
}

function compared(
  populations: { base: DirectPopulation; cand: DirectPopulation },
  policy: ComparisonPolicy | null = eager,
): ComparisonReport {
  const store = workspace.open();
  importDirect(store, populations.base, populations.cand);
  return compareDirect(store, populations.base, populations.cand, policy === null ? {} : { policy });
}

const labelsOf = (report: ComparisonReport): (string | null)[] => [
  ...report.cases.flatMap((c) => [c.label, ...c.criteria.map((x) => x.label)]),
  ...report.metrics.map((m) => m.label),
];

describe("a dataset or expectation difference is decided case by case when cases are paired", () => {
  test("a differing dataset name makes the comparison incomplete, not incomparable: each case is labelled on its own evidence, the aggregate metric is not", () => {
    const cases = [{ id: "c", trials: [pass()] }];
    const report = compared(
      pair(
        { cases, dataset: "set-a", metrics: [rate(0.5)] },
        { cases, dataset: "set-b", metrics: [rate(0.7)] },
      ),
    );

    expect(flagsOf(report, "dataset_differs")[0]).toMatchObject({ severity: "incomplete" });
    expect(report.comparability.status).toBe("incomplete");
    expect(report.labels.state).toBe("available");
    expect(caseOf(report, "c").label).toBe("unchanged");
    // A metric aggregates the whole population, which is not one dataset.
    expect(report.metrics[0]?.label).toBeNull();
    expect(report.metrics[0]?.labelWithheld).toMatch(/dataset_differs/);
    // The delta is still reported.
    expect(report.metrics[0]?.delta).toBeCloseTo(0.2);
  });

  test("counts which side passed each criterion, over like-for-like cases only", () => {
    const at = (id: string, g: "passed" | "failed", expectations = "v1") => ({
      id,
      trials: [{ results: { g }, expectations }],
    });
    const report = compared(
      pair(
        {
          cases: [
            at("a", "passed"),
            at("b", "passed"),
            at("c", "failed"),
            at("d", "failed"),
            at("e", "passed"),
          ],
        },
        {
          cases: [
            at("a", "passed"),
            at("b", "failed"),
            at("c", "passed"),
            at("d", "failed"),
            at("e", "failed", "v2"),
          ],
        },
      ),
      null,
    );

    expect(report.alignment).toMatchObject({
      criteria: [
        {
          criterion: "g",
          passedBoth: 1,
          passedBaselineOnly: 1,
          passedCandidateOnly: 1,
          passedNeither: 1,
          notCounted: 1,
        },
      ],
    });
  });

  test("only the cases assessed against different expectations are withheld", () => {
    const base = directPopulation({
      runId: "base",
      expectationVersion: "expectations-v1",
      metrics: [rate(0.5)],
      cases: [
        { id: "same", trials: [fail()] },
        { id: "moved", trials: [{ results: { g: "passed" }, expectations: "v1" }] },
      ],
    });
    const cand = directPopulation({
      runId: "cand",
      expectationVersion: "expectations-v2",
      metrics: [rate(0.7)],
      cases: [
        { id: "same", trials: [pass()] },
        { id: "moved", trials: [{ results: { g: "passed" }, expectations: "v2" }] },
      ],
    });
    const report = compared({ base, cand });

    expect(flagsOf(report, "expectation_version_differs")[0]).toMatchObject({ severity: "incomplete" });
    expect(flagsOf(report, "expectations_differ")[0]).toMatchObject({ severity: "incomplete" });
    expect(report.comparability.status).toBe("incomplete");
    expect(report.labels.state).toBe("available");
    expect(caseOf(report, "same").label).toBe("improved");
    expect(caseOf(report, "moved").label).toBeNull();
    expect(caseOf(report, "moved").labelWithheld).toMatch(/different expectations/);
    // It passes on both sides, and is still a changed case: the expected answer is not the same.
    expect(caseOf(report, "moved").changed).toBe(true);
    expect(report.metrics[0]?.label).toBeNull();
    expect(report.metrics[0]?.labelWithheld).toMatch(/expectation_version_differs/);
  });

  test("an expectation digest that is missing on one side withholds that case only", () => {
    const base = directPopulation({
      runId: "base",
      cases: [
        { id: "a", trials: [fail()] },
        { id: "b", trials: [{ results: { g: "passed" }, expectations: null }] },
      ],
    });
    const cand = directPopulation({
      runId: "cand",
      cases: [
        { id: "a", trials: [pass()] },
        { id: "b", trials: [pass()] },
      ],
    });
    const report = compared({ base, cand });

    expect(caseOf(report, "a").label).toBe("improved");
    expect(caseOf(report, "b").label).toBeNull();
    expect(caseOf(report, "b").labelWithheld).toMatch(/not both known/);
  });
});

describe("a comparison flagged incomparable carries no label anywhere", () => {
  test("the same populations on one dataset are labelled", () => {
    const cases = [{ id: "c", trials: [pass()] }];
    const report = compared(pair({ cases, metrics: [rate(0.5)] }, { cases, metrics: [rate(0.7)] }));

    expect(report.comparability.status).toBe("clear");
    expect(report.labels).toMatchObject({ state: "available", reasons: [] });
    expect(caseOf(report, "c").label).toBe("unchanged");
    expect(report.metrics[0]?.label).toBe("improved");
  });
});

describe("aggregate metric labels need the whole compared population to be like for like", () => {
  const cases = (extra: readonly DirectCase[] = []) => [
    { id: "one", trials: [pass()] },
    { id: "two", trials: [fail()] },
    ...extra,
  ];

  test("withholds them while any case is unmatched, changed, or only matched by id", () => {
    const variants: [string, DirectCase, DirectCase | undefined, RegExp][] = [
      ["a case on the candidate only", { id: "late", trials: [pass()] }, undefined, /candidate side only/],
      [
        "a case whose input changed",
        { id: "m", digest: "a", trials: [pass()] },
        { id: "m", digest: "b", trials: [pass()] },
        /input changed/,
      ],
      [
        "a case matched by id only",
        { id: "m", digest: "a", trials: [pass()] },
        { id: "m", digest: null, trials: [pass()] },
        /only the case id matches/,
      ],
    ];
    for (const [name, onCandidate, onBaseline, reason] of variants) {
      const report = compared(
        pair(
          { cases: cases(onBaseline === undefined ? [] : [onBaseline]), metrics: [rate(0.5)] },
          { cases: cases([onCandidate]), metrics: [rate(0.7)] },
        ),
      );
      const metric = report.metrics[0];
      expect(metric?.delta, name).toBeCloseTo(0.2);
      expect(metric?.label, name).toBeNull();
      expect(metric?.labelWithheld, name).toMatch(/whole compared population is like for like/);
      expect(metric?.labelWithheld, name).toMatch(reason);
      // The cases that are like for like are still labelled.
      expect(caseOf(report, "one").label, name).toBe("unchanged");
    }
  });

  test("withholds them while the evidence is incomplete, though cases that are like for like keep their labels", () => {
    const base = (extra: readonly DirectCase[], options: Partial<DirectOptions> = {}) => ({
      cases: [...cases(), ...extra],
      metrics: [rate(0.5)],
      ...options,
    });
    const cand = (extra: readonly DirectCase[], options: Partial<DirectOptions> = {}) => ({
      cases: [...cases(), ...extra],
      metrics: [rate(0.7)],
      ...options,
    });
    const unassessed: DirectCase = { id: "extra", trials: [{}] };
    const incomplete: [string, ReturnType<typeof pair>][] = [
      ["dataset_unknown", pair(base([], { dataset: null }), cand([], { dataset: null }))],
      ["units_unassessed", pair(base([unassessed]), cand([unassessed]))],
    ];
    for (const [code, populations] of incomplete) {
      const report = compared(populations);
      expect(flagCodes(report), code).toContain(code);
      expect(report.metrics[0]?.label, code).toBeNull();
      expect(report.metrics[0]?.labelWithheld, code).toContain(`the evidence is incomplete (`);
      expect(report.metrics[0]?.labelWithheld, code).toContain(code);
      expect(caseOf(report, "one").label, code).toBe("unchanged");
    }
  });

  test("labels them when every case is matched, assessed completely, and the evidence is complete", () => {
    const report = compared(
      pair({ cases: cases(), metrics: [rate(0.5)] }, { cases: cases(), metrics: [rate(0.7)] }),
    );
    expect(report.comparability.status).toBe("clear");
    expect(report.metrics[0]).toMatchObject({ label: "improved", labelWithheld: null });
  });
});

describe("case keys", () => {
  test("an assessment of every arm and an assessment of one arm share no key space, and say so", () => {
    const cases = [{ id: "c", trials: [pass()] }];
    const report = compared(pair({ cases, armSpanning: true }, { cases }));

    expect(flagsOf(report, "case_keys_differ")[0]).toMatchObject({ severity: "incomparable", side: "both" });
    expect(flagsOf(report, "case_keys_differ")[0]?.message).toMatch(
      /arm-qualified scenario ids.*scenario ids of one arm/,
    );
    expect(report.comparability.status).toBe("incomparable");
    expect(report.alignment.state).toBe("unavailable");
    expect(report.cases).toEqual([]);
    expect(labelsOf(report).every((label) => label === null)).toBe(true);
  });

  test("two assessments of every arm pair a scenario under one arm with the same scenario under that arm", () => {
    const cases: DirectCase[] = [
      { id: "s", armId: "A0", trials: [pass()] },
      { id: "s", armId: "A1", trials: [pass()] },
    ];
    const report = compared(pair({ cases, armSpanning: true }, { cases, armSpanning: true }));

    expect(report.cases.map((c) => c.caseKey)).toEqual(["A0/s", "A1/s"]);
    expect(report.cases.map((c) => c.alignment)).toEqual(["matched", "matched"]);
    expect(report.cases.map((c) => c.label)).toEqual(["unchanged", "unchanged"]);
  });

  test("an arm and a scenario whose ids contain a slash are never one case", () => {
    const cases: DirectCase[] = [
      { id: "b/c", armId: "a", trials: [pass()] },
      { id: "c", armId: "a/b", trials: [fail()] },
    ];
    const report = compared(pair({ cases, armSpanning: true }, { cases, armSpanning: true }));

    expect(report.cases).toHaveLength(2);
    expect(new Set(report.cases.map((c) => c.caseKey)).size).toBe(2);
    for (const entry of report.cases) {
      expect(entry.baseline?.repetitions.observed).toBe(1);
      expect(entry.alignment).toBe("matched");
    }
    // Plain ids still read as arm/scenario.
    expect(report.cases.map((c) => c.caseKey)).toContain("a/b/c");
  });
});

describe("a run that is not stored is not a shared run", () => {
  test("two assessments of one unstored run have an unknown dataset, not the same one", () => {
    const store = workspace.open();
    const arm = (armId: string) =>
      directPopulation({
        runId: "run-one",
        armId,
        cases: [{ id: "c", trials: [pass()] }],
        metrics: [rate(0.5)],
      });
    const a = arm("A0");
    const b = arm("A1");
    for (const p of [a, b]) store.importRecords(p.records.filter((r) => r.kind !== "run"));
    const report = compareDirect(store, a, b, { policy: eager });

    expect(flagCodes(report)).toEqual(expect.arrayContaining(["run_not_stored", "dataset_unknown"]));
    expect(flagsOf(report, "dataset_unknown")[0]).toMatchObject({ severity: "incomplete" });
    expect(report.metrics[0]?.label).toBeNull();
    expect(report.metrics[0]?.labelWithheld).toMatch(/dataset_unknown/);
  });
});

describe("repetitions", () => {
  test("a case with failed repetitions on one side is not labelled against a fully assessed one, and says why", () => {
    const report = compared(
      pair(
        {
          cases: [
            { id: "partial", trials: [fail(), { outcome: "failed" }, { outcome: "failed" }] },
            { id: "whole", trials: [fail(), fail(), fail()] },
          ],
        },
        {
          cases: [
            { id: "partial", trials: [pass(), pass(), pass()] },
            { id: "whole", trials: [pass(), pass(), pass()] },
          ],
        },
      ),
    );

    const partial = caseOf(report, "partial");
    // Visible: three observed, one assessed, two failed.
    expect(partial.baseline?.repetitions).toEqual({ observed: 3, assessed: 1, reused: 0, failed: 2 });
    expect(partial.baseline?.status).toBe("assessed");
    expect(partial.label).toBeNull();
    expect(partial.labelWithheld).toMatch(/partially assessed/);
    expect(partial.labelWithheld).toMatch(
      /the baseline assessed 1 of 3 independent repetitions \(2 failed or interrupted\)/,
    );
    expect(partial.criteria[0]?.label).toBeNull();
    expect(partial.criteria[0]?.labelWithheld).toMatch(/partially assessed/);
    expect(flagsOf(report, "units_failed")[0]).toMatchObject({ side: "baseline" });
    // The control: the same shape with every repetition assessed is labelled.
    expect(caseOf(report, "whole").label).toBe("improved");
  });

  test("equal counts do not make partial assessment comparable, and an unassessed repetition is named", () => {
    const trials = [pass(), pass(), {}];
    const report = compared(pair({ cases: [{ id: "c", trials }] }, { cases: [{ id: "c", trials }] }));
    const entry = caseOf(report, "c");

    expect(entry.label).toBeNull();
    expect(entry.labelWithheld).toMatch(
      /partially assessed.*the baseline assessed 2 of 3.*1 not assessed.*the candidate assessed 2 of 3/,
    );
  });

  test("a different number of fully assessed repetitions is not labelled, and says so", () => {
    const report = compared(
      pair(
        { cases: [{ id: "c", trials: [pass(), pass()] }] },
        { cases: [{ id: "c", trials: [pass(), pass(), pass()] }] },
      ),
    );
    const entry = caseOf(report, "c");

    expect(entry.repetitionsDiffer).toBe(true);
    expect(entry.label).toBeNull();
    expect(entry.labelWithheld).toMatch(
      /the repetitions differ: 2 independent repetitions on the baseline against 3 on the candidate/,
    );
    expect(flagsOf(report, "repetitions_differ")[0]).toMatchObject({ severity: "note" });
  });

  test("a failed repetition that was evaluated adds nothing to the criterion tally or its evidence", () => {
    const report = compared(
      pair(
        { cases: [{ id: "c", trials: [pass(), { outcome: "failed", results: { g: "failed" } }] }] },
        { cases: [{ id: "c", trials: [pass(), pass()] }] },
      ),
    );
    const criterion = caseOf(report, "c").criteria[0];

    expect(criterion?.baseline).toMatchObject({ passed: 1, notMet: 0 });
    expect(criterion?.evidence.baseline).toHaveLength(1);
    expect(criterion?.evidence.candidate).toHaveLength(2);
    expect(caseOf(report, "c").baseline?.repetitions).toMatchObject({ observed: 2, assessed: 1, failed: 1 });
    expect(criterion?.label).toBeNull();
  });
});

describe("a criterion is labelled only when both sides' verdicts are complete", () => {
  test("unevaluated results on one side withhold the label, with the counts that explain it", () => {
    const report = compared(
      pair(
        {
          cases: [
            {
              id: "c",
              trials: [pass(), { results: { g: "not_evaluated" } }, { results: { g: "not_evaluated" } }],
            },
            { id: "pending-too", trials: [pass()] },
          ],
        },
        {
          cases: [
            { id: "c", trials: [pass(), pass(), pass()] },
            { id: "pending-too", trials: [{ results: { g: "not_evaluated" } }] },
          ],
        },
      ),
    );
    const criterion = caseOf(report, "c").criteria[0];

    expect(criterion?.baseline).toMatchObject({ passed: 1, unevaluated: 2 });
    expect(criterion?.candidate).toMatchObject({ passed: 3, unevaluated: 0 });
    expect(criterion?.label).toBeNull();
    expect(criterion?.labelWithheld).toMatch(
      /verdict on the baseline is incomplete \(passed 1, unevaluated 2\)/,
    );
    expect(caseOf(report, "c").label).toBeNull();
    expect(caseOf(report, "c").labelWithheld).toMatch(
      /^criterion g withheld: the verdict on the baseline is incomplete/,
    );
  });

  test("a result the evaluation lacks, or that errored, also withholds it", () => {
    const report = compared(
      pair(
        {
          cases: [
            { id: "lacking", trials: [pass(), { results: { h: "passed" } }] },
            { id: "errored", trials: [pass(), { results: { g: "error" } }] },
          ],
        },
        {
          cases: [
            { id: "lacking", trials: [pass(), pass()] },
            { id: "errored", trials: [pass(), pass()] },
          ],
        },
      ),
    );

    const lacking = caseOf(report, "lacking").criteria.find((x) => x.criterion === "g");
    expect(lacking?.baseline).toMatchObject({ passed: 1, missing: 1 });
    expect(lacking?.label).toBeNull();
    expect(lacking?.labelWithheld).toMatch(/incomplete \(passed 1, missing 1\)/);
    const errored = caseOf(report, "errored").criteria[0];
    expect(errored?.baseline).toMatchObject({ passed: 1, failed: 1 });
    expect(errored?.labelWithheld).toMatch(/incomplete \(passed 1, failed 1\)/);
  });

  test("complete verdicts on both sides are labelled", () => {
    const report = compared(
      pair(
        { cases: [{ id: "c", trials: [pass(), fail()] }] },
        { cases: [{ id: "c", trials: [pass(), pass()] }] },
      ),
    );
    expect(caseOf(report, "c").criteria[0]).toMatchObject({ label: "improved", labelWithheld: null });
  });
});

describe("no policy", () => {
  test("labels nothing and states no reason for withholding", () => {
    const cases = [{ id: "c", trials: [pass()] }];
    const report = compared(pair({ cases, metrics: [rate(0.5)] }, { cases, metrics: [rate(0.7)] }), null);

    expect(report.labels.state).toBe("no_policy");
    expect(labelsOf(report).every((label) => label === null)).toBe(true);
  });
});
