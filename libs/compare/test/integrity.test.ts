import { describe, expect, test } from "bun:test";
import { identityKey, known, recordId } from "@assay/records";
import type { AnyRecord, AssessmentRecord, Metric, ObservationRecord } from "@assay/records";
import { directPopulation, summaryComparisonRow } from "@assay/testing";
import type { DirectCase, DirectOptions, DirectPopulation, DirectTrial } from "@assay/testing";
import type { Store } from "@assay/store";
import { useWorkspace } from "@assay/testing/workspace";
import { compare } from "../src/index";
import type { ComparisonPolicy, ComparisonReport } from "../src/index";
import { caseOf, compareDirect, flagCodes, flagsOf, importDirect } from "./support";

// What a label rests on. A case is labelled only when every criterion either side holds is labelled; a
// criterion only when every repetition on both sides has a verdict; and no case, criterion, or metric
// only when the evidence behind it is intact. Populations are built directly, so each condition holds or
// fails exactly where the test says, and stored in a real SQLite store.

const workspace = useWorkspace("demo");

/** A policy that would label anything it is asked about: a withheld label is the library's doing. */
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

const results = (r: NonNullable<DirectTrial["results"]>): DirectTrial => ({ results: r });
const pass = (): DirectTrial => results({ g: "passed" });

type Options = Partial<DirectOptions> & { cases: readonly DirectCase[] };

function populations(base: Options, cand: Options) {
  return {
    base: directPopulation({ runId: "base", ...base }),
    cand: directPopulation({ runId: "cand", ...cand }),
  };
}

function compared(pair: { base: DirectPopulation; cand: DirectPopulation }): ComparisonReport {
  const store = workspace.open();
  importDirect(store, pair.base, pair.cand);
  return compareDirect(store, pair.base, pair.cand, { policy: eager });
}

describe("a case is labelled only when every criterion it holds is labelled", () => {
  test("a withheld criterion withholds the case, whatever the labelled ones say", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [results({ g: "failed", h: "not_evaluated" })] }] },
        { cases: [{ id: "c", trials: [results({ g: "passed", h: "not_evaluated" })] }] },
      ),
    );
    const entry = caseOf(report, "c");

    expect(entry.criteria.find((x) => x.criterion === "g")?.label).toBe("improved");
    expect(entry.criteria.find((x) => x.criterion === "h")?.label).toBeNull();
    expect(entry.label).toBeNull();
    expect(entry.labelWithheld).toMatch(/^criterion h withheld: no verdict on the baseline/);
    expect(entry.labelBasis).toEqual({ labelled: 1, withheld: 1, inapplicable: 0 });
  });

  test("a case whose criteria are all labelled still reads as a whole", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [results({ g: "failed", h: "passed" })] }] },
        { cases: [{ id: "c", trials: [results({ g: "passed", h: "failed" })] }] },
      ),
    );
    expect(caseOf(report, "c")).toMatchObject({ label: "mixed", labelBasis: { labelled: 2, withheld: 0 } });
  });
});

describe("a criterion is labelled only when both sides count the same verdicts", () => {
  test("an inapplicable repetition leaves a side with fewer verdicts, so the criterion is withheld", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [pass(), results({ g: "inapplicable" })] }] },
        { cases: [{ id: "c", trials: [pass(), pass()] }] },
      ),
    );
    const criterion = caseOf(report, "c").criteria[0];

    expect(criterion?.baseline).toMatchObject({ passed: 1, inapplicable: 1 });
    expect(criterion?.label).toBeNull();
    expect(criterion?.labelWithheld).toMatch(
      /^different verdict coverage: the baseline holds 1 verdicts over 2 independent repetitions \(passed 1, inapplicable 1\) and the candidate 2 over 2/,
    );
    expect(caseOf(report, "c").label).toBeNull();
  });

  test("equal counts of inapplicable results do not make the verdict denominators the repetitions", () => {
    const trials = [pass(), results({ g: "inapplicable" })];
    const report = compared(populations({ cases: [{ id: "c", trials }] }, { cases: [{ id: "c", trials }] }));
    expect(caseOf(report, "c").criteria[0]?.labelWithheld).toMatch(/^different verdict coverage/);
  });
});

describe("a criterion that never applied to a case is no gap", () => {
  const never = (extra: Record<string, "passed" | "failed"> = { g: "passed" }): DirectTrial =>
    results({ ...extra, u: "inapplicable" });
  const NOT_APPLICABLE = "not applicable to this case on either side";

  test("inapplicable in every repetition on both sides: listed, unlabelled, and the case is still labelled", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [never({ g: "failed" }), never({ g: "failed" })] }] },
        { cases: [{ id: "c", trials: [never({ g: "passed" }), never({ g: "passed" })] }] },
      ),
    );
    const entry = caseOf(report, "c");
    const u = entry.criteria.find((x) => x.criterion === "u");

    expect(entry.criteria.map((x) => x.criterion)).toEqual(["g", "u"]);
    expect(u).toMatchObject({
      baseline: { inapplicable: 2, passed: 0, notMet: 0 },
      candidate: { inapplicable: 2, passed: 0, notMet: 0 },
      inapplicableOnBothSides: true,
      label: null,
      labelWithheld: NOT_APPLICABLE,
    });
    expect(entry.criteria.find((x) => x.criterion === "g")).toMatchObject({
      inapplicableOnBothSides: false,
      label: "improved",
    });
    expect(entry).toMatchObject({
      label: "improved",
      labelWithheld: null,
      labelBasis: { labelled: 1, withheld: 0, inapplicable: 1 },
    });
    // The coverage section still counts the state as its own.
    expect(report.baseline.coverage.criteria.total).toMatchObject({ inapplicable: 2, passed: 0, notMet: 2 });
    expect(report.labels.state).toBe("available");
    expect(flagCodes(report)).not.toContain("pending_review");
  });

  test("a case holding nothing else is not labelled, and says every criterion is not applicable", () => {
    const only = { cases: [{ id: "c", trials: [results({ u: "inapplicable" })] }] };
    const entry = caseOf(compared(populations(only, only)), "c");

    expect(entry.label).toBeNull();
    expect(entry.labelBasis).toEqual({ labelled: 0, withheld: 0, inapplicable: 1 });
    expect(entry.labelWithheld).toMatch(/every criterion is not applicable to this case on either side/);
  });

  test("inapplicable on one side only stays withheld, and withholds the case", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [never()] }] },
        { cases: [{ id: "c", trials: [results({ g: "passed", u: "passed" })] }] },
      ),
    );
    const entry = caseOf(report, "c");
    const u = entry.criteria.find((x) => x.criterion === "u");

    expect(u?.inapplicableOnBothSides).toBe(false);
    expect(u?.labelWithheld).toMatch(/^no verdict on the baseline/);
    expect(entry.label).toBeNull();
    expect(entry.labelWithheld).toMatch(/criterion u withheld/);
    expect(entry.labelBasis).toEqual({ labelled: 1, withheld: 1, inapplicable: 0 });
  });

  test("inapplicable in only some repetitions stays withheld as a different verdict coverage", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [never(), results({ g: "passed", u: "passed" })] }] },
        { cases: [{ id: "c", trials: [never(), results({ g: "passed", u: "failed" })] }] },
      ),
    );
    const entry = caseOf(report, "c");
    const u = entry.criteria.find((x) => x.criterion === "u");

    expect(u?.inapplicableOnBothSides).toBe(false);
    expect(u?.labelWithheld).toMatch(/^different verdict coverage/);
    expect(entry.label).toBeNull();
  });

  test("inapplicable on both sides in some repetitions and absent in another is not exempt", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [never(), pass()] }] },
        { cases: [{ id: "c", trials: [never(), pass()] }] },
      ),
    );
    const u = caseOf(report, "c").criteria.find((x) => x.criterion === "u");

    expect(u).toMatchObject({ inapplicableOnBothSides: false, baseline: { inapplicable: 1, missing: 1 } });
    expect(u?.label).toBeNull();
    expect(caseOf(report, "c").label).toBeNull();
  });

  test("an errored or unevaluated result beside the inapplicable ones is a gap", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [never(), results({ g: "passed", u: "error" })] }] },
        { cases: [{ id: "c", trials: [never(), never()] }] },
      ),
    );
    expect(caseOf(report, "c").criteria.find((x) => x.criterion === "u")?.inapplicableOnBothSides).toBe(
      false,
    );
    expect(caseOf(report, "c").label).toBeNull();
  });

  test("the case is still withheld for its own reasons, and the exempt criterion keeps its reason", () => {
    const report = compared(
      populations(
        { cases: [{ id: "c", trials: [never(), never()] }] },
        { cases: [{ id: "c", trials: [never()] }] },
      ),
    );
    const entry = caseOf(report, "c");

    expect(entry.label).toBeNull();
    expect(entry.labelWithheld).toMatch(/^the repetitions differ/);
    expect(entry.criteria.find((x) => x.criterion === "u")?.labelWithheld).toBe(NOT_APPLICABLE);
  });

  test("without a policy the fact is stated and nothing is labelled", () => {
    const pair = populations(
      { cases: [{ id: "c", trials: [never()] }] },
      { cases: [{ id: "c", trials: [never()] }] },
    );
    const store = workspace.open();
    importDirect(store, pair.base, pair.cand);
    const u = caseOf(compareDirect(store, pair.base, pair.cand), "c").criteria.find(
      (x) => x.criterion === "u",
    );

    expect(u).toMatchObject({ inapplicableOnBothSides: true, label: null, labelWithheld: null });
  });
});

/** The same observation, stored again with a different outcome: a conflicting version of the trial. */
function conflicting(population: DirectPopulation, scenario: string): AnyRecord {
  const original = population.observations.find(
    (o) => o.key.scheme === "native" && o.key.scenarioId === scenario,
  );
  if (original === undefined) throw new Error(`no observation of ${scenario}`);
  const other: ObservationRecord = { ...original, outcome: "failed", error: "a second stored version" };
  return other;
}

describe("a label needs the evidence behind it to be intact", () => {
  const cases = [
    { id: "hit", trials: [pass()] },
    { id: "clean", trials: [pass()] },
  ];

  test("conflicting versions of one case's observation withhold that case and not the others", () => {
    const pair = populations({ cases }, { cases });
    const store = workspace.open();
    importDirect(store, pair.base, pair.cand);
    store.importRecords([conflicting(pair.base, "hit")]);
    const report = compareDirect(store, pair.base, pair.cand, { policy: eager });

    expect(flagsOf(report, "conflicting_versions")[0]).toMatchObject({ side: "baseline" });
    const hit = caseOf(report, "hit");
    expect(hit.label).toBeNull();
    expect(hit.labelWithheld).toMatch(
      /the evidence for the case is not intact on the baseline: 1 observation\(s\) with conflicting stored versions/,
    );
    expect(hit.criteria[0]?.label).toBeNull();
    expect(hit.criteria[0]?.labelWithheld).toMatch(/not intact/);
    // Another case is unaffected.
    expect(caseOf(report, "clean").label).toBe("unchanged");
    expect(report.labels.state).toBe("available");
  });

  test("trials expected but never observed withhold every case, since no case can be said to hold them all", () => {
    const report = compared(populations({ cases, expectedTrials: 3 }, { cases }));

    expect(flagsOf(report, "units_unassessed")[0]).toMatchObject({ side: "baseline" });
    expect(report.labels.state).toBe("withheld");
    expect(report.cases.every((entry) => entry.label === null)).toBe(true);
    expect(caseOf(report, "clean").labelWithheld).toMatch(/units_unassessed/);
  });
});

/**
 * A view of a real store whose observation listings leave out some trials. A consistent store refuses
 * an assessment whose member belongs to another arm or run, so a member outside the listing the
 * assessment reads can only come from a store that lags or was damaged; this stands in for one.
 */
function withoutFromListings(store: Store, identities: ReadonlySet<string>): Store {
  return new Proxy(store, {
    get(target, property) {
      if (property === "listObservations") {
        return (...args: Parameters<Store["listObservations"]>) =>
          target.listObservations(...args).filter((o) => !identities.has(o.identity));
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("a member trial outside the scope the assessment reads is not another repetition", () => {
  const options = (): Options => ({
    cases: [
      { id: "s1", trials: [pass(), pass()] },
      { id: "s2", trials: [pass()] },
    ],
  });

  test("is read, flagged, and kept out of the case's repetitions, and the case is not labelled", () => {
    const pair = populations(options(), options());
    const store = workspace.open();
    importDirect(store, pair.base, pair.cand);
    const outside = new Set(
      [pair.base, pair.cand].flatMap((p) =>
        p.observations
          .filter((o) => o.key.scheme === "native" && o.key.scenarioId === "s1" && o.key.repetition === 1)
          .map((o) => identityKey(o)),
      ),
    );
    expect(outside.size).toBe(2);
    const report = compare(withoutFromListings(store, outside), pair.base.assessment, pair.cand.assessment, {
      policy: eager,
    });

    for (const side of ["baseline", "candidate"] as const) {
      expect(flagsOf(report, "member_out_of_scope").find((f) => f.side === side)).toMatchObject({
        severity: "incomplete",
        details: { cases: ["s1"] },
      });
    }
    const entry = caseOf(report, "s1");
    expect(entry.baseline?.repetitions).toMatchObject({ observed: 1, assessed: 1 });
    expect(entry.baseline?.evidence).toHaveLength(1);
    expect(entry.criteria[0]?.baseline).toMatchObject({ passed: 1, notMet: 0 });
    expect(entry.label).toBeNull();
    expect(entry.labelWithheld).toMatch(/member trial\(s\) outside the assessment's arm or run/);
    // A case the member does not belong to is labelled.
    expect(caseOf(report, "s2").label).toBe("unchanged");
    expect(report.comparability.status).toBe("incomplete");
  });
});

describe("a summaries-only pair carries the same integrity gate", () => {
  // Rows state the same context, so their metrics compare; this row also states trials it expected.
  const rowPolicy: ComparisonPolicy = {
    id: "rows",
    version: "1",
    acceptScorerDifference: () => ({ accepted: true, reason: "one comparison command scores every row" }),
    metric: ({ baseline }) => ({
      direction: baseline.direction === "unknown" ? "not_directional" : baseline.direction,
    }),
  };

  const run = (candidate: Partial<AssessmentRecord>): ComparisonReport => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({ sequence: 2, metrics: { keep_agreement_confident: 0.95 } });
    const assessment = b.records.find((r): r is AssessmentRecord => r.kind === "assessment");
    if (assessment === undefined) throw new Error("expected an assessment");
    const changed: AssessmentRecord = { ...assessment, ...candidate };
    store.importRecords([...a.records, ...b.records.filter((r) => r !== assessment), changed]);
    return compare(store, a.assessment, recordId(changed), { policy: rowPolicy });
  };

  test("labels the metrics when nothing is unsettled", () => {
    const report = run({});
    expect(report.alignment.state).toBe("unavailable");
    expect(report.metrics.find((m) => m.name === "keep_agreement_confident")?.label).toBe("improved");
  });

  test("withholds every metric label when a side states expected units that are not assessed", () => {
    const report = run({ expectedTrials: known(10) });

    expect(report.alignment.state).toBe("unavailable");
    expect(flagsOf(report, "units_unassessed")[0]).toMatchObject({ side: "candidate" });
    const metric = report.metrics.find((m) => m.name === "keep_agreement_confident");
    expect(metric?.delta).toBeCloseTo(0.05);
    expect(metric?.label).toBeNull();
    expect(metric?.labelWithheld).toMatch(/units_unassessed/);
    expect(report.metrics.every((m) => m.label === null)).toBe(true);
  });

  test("withholds them when only one side keeps per-case data and that data carries an incomplete flag", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({ sequence: 2, metrics: { keep_agreement_confident: 0.95 } });
    // The candidate row also retains one trial, which failed: the sides cannot be paired, and the
    // candidate's population is not complete.
    const trial: ObservationRecord = {
      kind: "observation",
      schemaVersion: 1,
      project: "demo",
      suite: "quality-eval",
      key: {
        scheme: "native",
        runId: b.run.key.scheme === "native" ? b.run.key.runId : "",
        armId: "A0",
        scenarioId: "s",
        repetition: 0,
      },
      scenarioDigest: { state: "missing", reason: "not recorded" },
      outcome: "failed",
      error: "synthetic failure",
      calls: [],
      outputs: [],
    };
    store.importRecords([...a.records, ...b.records, trial]);
    const report = compare(store, a.assessment, b.assessment, { policy: rowPolicy });

    expect(report.alignment.state).toBe("unavailable");
    expect(flagsOf(report, "units_failed")[0]).toMatchObject({ side: "candidate", severity: "incomplete" });
    const metric = report.metrics.find((m) => m.name === "keep_agreement_confident");
    expect(metric?.delta).toBeCloseTo(0.05);
    expect(metric?.label).toBeNull();
    expect(metric?.labelWithheld).toMatch(/units_failed/);
  });
});

describe("a metric declared with different directions is not labelled", () => {
  const metric = (name: string, direction: Metric["direction"], value: number): Metric => ({
    name,
    unit: known("fraction"),
    direction,
    aggregation: "rate",
    value: { state: "computed", value },
  });
  const cases = [{ id: "c", trials: [pass()] }];

  test("shows the delta, withholds the label with its reason, and flags it", () => {
    const report = compared(
      populations(
        {
          cases,
          metrics: [metric("pass_rate", "higher_is_better", 0.5), metric("steady", "lower_is_better", 3)],
        },
        {
          cases,
          metrics: [metric("pass_rate", "lower_is_better", 0.7), metric("steady", "lower_is_better", 2)],
        },
      ),
    );

    const differing = report.metrics.find((m) => m.name === "pass_rate");
    expect(differing).toMatchObject({ state: "compared", label: null });
    expect(differing?.delta).toBeCloseTo(0.2);
    expect(differing?.labelWithheld).toMatch(/^directions differ: the baseline declares higher_is_better/);
    expect(differing?.definition.candidate?.direction).toBe("lower_is_better");
    expect(flagsOf(report, "metric_directions_differ")[0]).toMatchObject({
      severity: "incomplete",
      details: { names: ["pass_rate"] },
    });
    // A metric the sides declare alike is still labelled.
    expect(report.metrics.find((m) => m.name === "steady")?.label).toBe("regressed");
  });
});
