import { describe, expect, test } from "bun:test";
import { ProjectRestrictedError } from "@assay/store";
import {
  alterSource,
  copySource,
  directPopulation,
  importFromAdapter,
  referenceAdapter,
} from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { identityKey, recordId } from "@assay/records";
import { AssessmentNotFoundError, COVERAGE_STATES, SelectionNotReadError, compare } from "../src/index";
import type { ComparisonPolicy } from "../src/index";
import { caseOf, compareDirect, flagCodes, flagsOf, importCorrection, importDirect } from "./support";

// The comparison of a scorer correction: two runs that share an arm, scored at different commits, with
// five scenarios whose digests changed, one side never reviewed and the other reviewed. The sources are
// synthetic and written to a temp directory, read through the reference adapter, and stored in a real
// SQLite store; `compare` reads them back through the store's public interface.

const workspace = useWorkspace("demo");

const answersPolicy: ComparisonPolicy = {
  id: "answers-policy",
  version: "1",
  settings: { rule: "more passed gates is better" },
  acceptScorerDifference: () => ({
    accepted: true,
    reason: "the corrected scorer is applied to both arms' evidence under the same checks",
  }),
  metric: ({ name }) =>
    name === "gates_passed" || name === "pass_rate"
      ? { direction: "higher_is_better" }
      : name === "pending_review"
        ? { direction: "lower_is_better" }
        : { direction: "not_directional" },
  criterion: ({ baseline, candidate }) => ({
    label:
      candidate.passed > baseline.passed
        ? "improved"
        : candidate.passed < baseline.passed
          ? "regressed"
          : "unchanged",
  }),
};

describe("resolving the two sides", () => {
  test("names both assessments with their runs, arms, evaluator, scorer attribution, expectations, and no policy", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterReviewed);

    expect(report.kind).toBe("comparison");
    expect(report.project).toBe("demo");
    expect(report.policy).toBeNull();
    expect(report.labels.state).toBe("no_policy");

    expect(report.baseline.assessment).toMatchObject({
      id: c.beforeOriginal,
      label: "original",
      conflict: false,
    });
    expect(report.candidate.assessment).toMatchObject({ id: c.afterReviewed, label: "reviewed-1" });
    expect(report.baseline.run.key).toEqual({ scheme: "native", runId: c.before.runId });
    expect(report.candidate.run.key).toEqual({ scheme: "native", runId: c.after.runId });
    expect(report.baseline.run.id).toStartWith("run:sha256:");
    expect(report.baseline.arm).toMatchObject({ armId: "A0-current", label: "Arm A0-current" });
    expect(report.candidate.arm?.armId).toBe("A0-current");
    expect(report.baseline.evaluator).toMatchObject({ id: "gates", revision: "3" });
    expect(report.baseline.scorerAttribution).toEqual({ state: "known", value: "6fddcb9" });
    expect(report.candidate.scorerAttribution).toEqual({ state: "known", value: "127e772" });
    expect(report.baseline.expectationVersion).toEqual({ state: "known", value: "expectations-v1" });
    expect(report.baseline.settings).toEqual({});
  });

  test("refuses an id that is not a stored assessment instead of choosing one", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const run = store.listRuns()[0]?.evidence?.id;
    if (run === undefined) throw new Error("no run stored");

    expect(() => compare(store, c.beforeOriginal, `assessment:sha256:${"0".repeat(64)}`)).toThrow(
      AssessmentNotFoundError,
    );
    // @ts-expect-error a run id is not an assessment id
    expect(() => compare(store, run, c.afterReviewed)).toThrow(/run record, not an assessment/);
  });

  test("refuses a selection of a record it does not read instead of ignoring it", () => {
    const store = workspace.open();
    const side = (runId: string) =>
      directPopulation({ runId, cases: [{ id: "c", trials: [{ results: { g: "passed" } }] }] });
    const base = side("base");
    const cand = side("cand");
    const elsewhere = side("elsewhere");
    importDirect(store, base, cand, elsewhere);
    const unrelated = elsewhere.observations[0];
    const own = base.observations[0];
    if (unrelated === undefined || own === undefined) throw new Error("expected observations");

    expect(() =>
      compareDirect(store, base, cand, { select: { [identityKey(unrelated)]: recordId(unrelated) } }),
    ).toThrow(SelectionNotReadError);
    expect(() =>
      compareDirect(store, base, cand, { select: { [identityKey(unrelated)]: recordId(unrelated) } }),
    ).toThrow(identityKey(unrelated));
    // A selection of something the comparison reads is accepted (here, the version it reads anyway).
    expect(() =>
      compareDirect(store, base, cand, { select: { [identityKey(own)]: recordId(own) } }),
    ).not.toThrow();
  });

  test("refuses while the project is restricted, and reads without writing", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const before = store.counts();

    compare(store, c.beforeOriginal, c.afterReviewed);
    expect(store.counts()).toEqual(before);

    store.restrict("held-out answers");
    expect(() => compare(store, c.beforeOriginal, c.afterReviewed)).toThrow(ProjectRestrictedError);
  });

  test("is plain data in a deterministic order: the same records give the same report", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const first = compare(store, c.beforeOriginal, c.afterReviewed, { policy: answersPolicy });
    const second = compare(store, c.beforeOriginal, c.afterReviewed, { policy: answersPolicy });

    expect(second).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    const keys = first.cases.map((x) => x.caseKey);
    expect(keys).toEqual([...keys].sort());
    expect(first.cases[0]?.criteria.map((x) => x.criterion)).toEqual([
      "gate-1",
      "gate-2",
      "gate-3",
      "gate-4",
      "rubric",
    ]);
  });
});

describe("matching by case key and scenario digest", () => {
  test("counts matched and changed-input cases with their denominators when the digest covers input only", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const { alignment } = compare(store, c.beforeOriginal, c.afterReviewed);
    if (alignment.state !== "available") throw new Error("expected an alignment");

    expect(alignment.cases).toEqual({ baseline: 25, candidate: 25, union: 25, shared: 25 });
    expect(alignment).toMatchObject({
      matched: 20,
      changedInput: 5,
      changedIdentity: 0,
      sameId: 0,
      unmatchedBaseline: 0,
      unmatchedCandidate: 0,
      pairs: { bothAssessed: 25, failed: 0, unassessed: 0 },
    });
  });

  test("calls a changed digest 'changed identity, input unknown' when the digest covers input and expectation", () => {
    const store = workspace.open();
    const side = (runId: string, moved: string) =>
      directPopulation({
        runId,
        covers: ["input", "expectation"],
        cases: [
          { id: "kept", trials: [{ results: { g: "passed" } }] },
          { id: "moved", digest: moved, trials: [{ results: { g: "passed" } }] },
        ],
      });
    const base = side("base", "before");
    const cand = side("cand", "after");
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand, { policy: answersPolicy });
    if (report.alignment.state !== "available") throw new Error("expected an alignment");

    expect(report.alignment).toMatchObject({ matched: 1, changedInput: 0, changedIdentity: 1 });
    const changed = report.cases.filter((x) => x.alignment === "changed_identity");
    expect(changed.map((x) => x.caseKey)).toEqual(["moved"]);
    for (const entry of changed) {
      expect(entry.inputEquivalence).toBe("unknown");
      expect(entry.label).toBeNull();
      expect(entry.labelWithheld).toMatch(/input equivalence is unknown/);
    }
    expect(caseOf(report, "kept").label).toBe("unchanged");
    const flag = flagsOf(report, "changed_identity_unclassified")[0];
    expect(flag).toMatchObject({ severity: "note" });
    expect(flag?.message).toMatch(/improvement claims are withheld/);
  });

  test("counts each case once however many repetitions it has, and states the rule", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterReviewed);
    if (report.alignment.state !== "available") throw new Error("expected an alignment");

    expect(report.baseline.coverage.units.assessed).toBe(50);
    expect(report.alignment.cases.union).toBe(25);
    expect(report.alignment.repetitionRule).toMatch(/never by repetition number/);
    const entry = caseOf(report, "sc-01");
    expect(entry.baseline?.repetitions).toEqual({ observed: 2, assessed: 2, reused: 0, failed: 0 });
    // Each criterion is tallied over the case's repetitions together.
    expect(entry.criteria.find((x) => x.criterion === "gate-1")?.baseline).toMatchObject({
      passed: 2,
      notMet: 0,
    });
  });
});

describe("a scorer difference is not an improvement", () => {
  test("states that the difference may reflect the scorer change and flags the comparison incomparable", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterOriginal);

    const flag = flagsOf(report, "scorer_differs")[0];
    expect(flag).toMatchObject({ severity: "incomparable", side: "both" });
    expect(flag?.message).toContain("6fddcb9");
    expect(flag?.message).toContain("127e772");
    expect(flag?.message).toMatch(/may reflect the scorer change/);
    expect(flag?.message).toMatch(/not evidence that the system improved/);
    expect(report.comparability.status).toBe("incomparable");
  });

  test("on the scorer-correction pair, a policy that accepts the scorer difference labels the matched cases and withholds only the rest", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterOriginal, { policy: answersPolicy });
    if (report.alignment.state !== "available") throw new Error("expected an alignment");

    expect(report.comparability.status).toBe("incomplete");
    expect(report.labels.state).toBe("available");
    const matched = report.cases.filter((e) => e.alignment === "matched");
    expect(report.alignment.matched).toBe(20);
    expect(matched).toHaveLength(20);
    // Criteria a verdict exists for are labelled; the rubric criterion is pending review on both sides, so
    // it is withheld and the case as a whole is too.
    const gate = matched.flatMap((e) => e.criteria.filter((x) => x.criterion.startsWith("gate-")));
    expect(gate.length).toBeGreaterThan(0);
    expect(gate.every((x) => x.label !== null)).toBe(true);
    for (const e of matched) {
      expect(e.criteria.find((x) => x.criterion === "rubric")?.labelWithheld).toMatch(/no verdict/);
      expect(e.label).toBeNull();
    }
    // A case whose scenario or expectations changed has no label at any level.
    for (const e of report.cases.filter((x) => x.alignment !== "matched")) {
      expect(e.label).toBeNull();
      expect(e.criteria.every((x) => x.label === null)).toBe(true);
    }
  });

  test("withholds every label under a policy that does not accept the difference", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const { acceptScorerDifference: _accepts, ...refusing } = answersPolicy;
    const report = compare(store, c.beforeOriginal, c.afterOriginal, { policy: refusing });

    expect(report.labels.state).toBe("withheld");
    expect(report.labels.reasons.join(" ")).toMatch(/scorers are not shown to be comparable/);
    expect(report.labels.scorerDifference).toMatchObject({ accepted: false });
    for (const entry of report.cases) {
      expect(entry.label).toBeNull();
      for (const criterion of entry.criteria) expect(criterion.label).toBeNull();
    }
    for (const metric of report.metrics) expect(metric.label).toBeNull();
  });

  test("gives labels where input is the same once the policy accepts the difference", () => {
    const store = workspace.open();
    const side = (runId: string, commit: string, g: "passed" | "failed") =>
      directPopulation({
        runId,
        commit,
        cases: [
          { id: "moved", trials: [{ results: { g } }] },
          { id: "kept", trials: [{ results: { g: "passed" } }] },
        ],
      });
    const base = side("base", "6fddcb9", "failed");
    const cand = side("cand", "127e772", "passed");
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand, { policy: answersPolicy });

    expect(report.policy).toEqual({
      id: "answers-policy",
      version: "1",
      settings: { rule: "more passed gates is better" },
    });
    expect(report.labels.state).toBe("available");
    expect(report.labels.scorerDifference).toMatchObject({
      accepted: true,
      differences: ["scorer_commit"],
    });
    const flag = flagsOf(report, "scorer_differs")[0];
    expect(flag?.severity).toBe("note");
    expect(flag?.message).toMatch(/accepted by policy answers-policy/);
    expect(caseOf(report, "moved").label).toBe("improved");
    expect(caseOf(report, "kept").label).toBe("unchanged");
  });

  test("labels nothing in the scorer correction compared as shipped, because that comparison is incomparable", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    // The first run's original assessment against the second run's reviewed one: the expectations
    // differ in five scenarios and only one side was reviewed. The policy accepts the scorer difference.
    const report = compare(store, c.beforeOriginal, c.afterReviewed, { policy: answersPolicy });

    expect(report.comparability.status).toBe("incomparable");
    expect(flagCodes(report)).toEqual(
      expect.arrayContaining(["expectations_differ", "review_coverage_differs"]),
    );
    expect(report.labels.state).toBe("withheld");
    expect(report.labels.reasons.join(" ")).toMatch(/flagged incomparable \(.*review_coverage_differs/);

    expect(report.cases).toHaveLength(25);
    for (const entry of report.cases) {
      expect(entry.label).toBeNull();
      expect(entry.labelWithheld).toMatch(/flagged incomparable/);
      for (const criterion of entry.criteria) {
        expect(criterion.label).toBeNull();
        expect(criterion.labelWithheld).toMatch(/flagged incomparable/);
      }
    }
    for (const metric of report.metrics) expect(metric.label).toBeNull();
    // Counts and deltas are still there: only the judgement is withheld.
    expect(caseOf(report, "sc-10").criteria.find((x) => x.criterion === "gate-4")).toMatchObject({
      baseline: { passed: 1, notMet: 1 },
      candidate: { passed: 2, notMet: 0 },
      changed: true,
    });
    expect(report.metrics.find((m) => m.name === "gates_passed")?.delta).not.toBeNull();
  });

  test("does not label aggregate metrics while the comparison is flagged incomparable", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterReviewed, { policy: answersPolicy });

    expect(report.comparability.status).toBe("incomparable");
    const passed = report.metrics.find((m) => m.name === "gates_passed");
    expect(passed).toMatchObject({ state: "compared" });
    expect(passed?.delta).not.toBeNull();
    expect(passed?.label).toBeNull();
    expect(passed?.labelWithheld).toMatch(/flagged incomparable/);
  });
});

describe("no policy", () => {
  test("reports counts, deltas, overlap, and coverage without any improvement or regression label", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterReviewed);

    for (const entry of report.cases) {
      expect(entry.label).toBeNull();
      expect(entry.labelBasis).toBeNull();
      expect(entry.labelWithheld).toBeNull();
      for (const criterion of entry.criteria) expect(criterion.label).toBeNull();
    }
    for (const metric of report.metrics) {
      expect(metric.label).toBeNull();
      expect(metric.direction).toBeNull();
    }
    const text = JSON.stringify(report);
    expect(text).not.toContain('"improved"');
    expect(text).not.toContain('"regressed"');

    // What is there instead: neutral counts of change.
    const changed = caseOf(report, "sc-10").criteria.find((x) => x.criterion === "gate-4");
    expect(changed).toMatchObject({ changed: true, label: null });
    expect(report.metrics.find((m) => m.name === "gates_passed")?.delta).toBeTypeOf("number");
  });
});

describe("coverage and review", () => {
  test("flags differing review coverage: reviewed on one side, pending on the other", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterReviewed);

    expect(report.baseline.coverage.review).toMatchObject({
      status: "pending",
      pendingReview: 50,
      amended: 0,
    });
    expect(report.candidate.coverage.review).toMatchObject({
      status: "complete",
      pendingReview: 0,
      amended: 50,
    });
    const flag = flagsOf(report, "review_coverage_differs")[0];
    expect(flag).toMatchObject({ severity: "incomparable" });
    expect(flag?.message).toMatch(/pending/);
    expect(flag?.message).toMatch(/complete/);
    // The criterion a person decides is unevaluated on one side and judged on the other.
    const rubric = (side: "baseline" | "candidate") =>
      report[side].coverage.criteria.byCriterion.find((x) => x.criterion === "rubric")?.tally;
    expect(rubric("baseline")).toMatchObject({ unevaluated: 50, passed: 0, notMet: 0 });
    expect(rubric("candidate")?.unevaluated).toBe(0);
  });

  test("shows pending review on both sides as a limit when neither is reviewed", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterOriginal);

    expect(flagCodes(report)).not.toContain("review_coverage_differs");
    expect(flagsOf(report, "pending_review").map((f) => f.side)).toEqual(["baseline", "candidate"]);
    expect(flagsOf(report, "pending_review")[0]?.message).toMatch(/50 of 50 assessed units/);
    // 50 units on each side hold an unevaluated criterion; the cases show it per criterion.
    const rubric = caseOf(report, "sc-01").criteria.find((x) => x.criterion === "rubric");
    expect(rubric).toMatchObject({
      baseline: { unevaluated: 2, passed: 0 },
      candidate: { unevaluated: 2, passed: 0 },
      changed: false,
    });
  });

  test("defines every coverage state it counts", () => {
    expect(COVERAGE_STATES).toEqual([
      "judged",
      "missing",
      "inapplicable",
      "failed",
      "unevaluated",
      "pending_review",
      "uncomputable",
      "unavailable",
    ]);
  });
});

describe("evidence links", () => {
  test("every case links to the observation and evaluation records on both sides", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const report = compare(store, c.beforeOriginal, c.afterReviewed, { policy: answersPolicy });

    for (const entry of report.cases) {
      for (const side of [entry.baseline, entry.candidate]) {
        expect(side?.evidence).toHaveLength(2);
        for (const link of side?.evidence ?? []) {
          expect(store.getVersion(link.observation)?.record.kind).toBe("observation");
          expect(link.evaluation).not.toBeNull();
          if (link.evaluation !== null)
            expect(store.getVersion(link.evaluation)?.record.kind).toBe("evaluation");
          expect(link.judgedObservation).toBe(link.observation);
        }
      }
    }
    // A reviewed side's evidence says which evaluations were amended; a criterion's evidence names the result.
    expect(caseOf(report, "sc-10").candidate?.evidence.map((l) => l.basis)).toEqual(["amended", "amended"]);
    const gate4 = caseOf(report, "sc-10").criteria.find((x) => x.criterion === "gate-4");
    expect(gate4?.evidence.baseline.map((e) => e.result)).toEqual(["failed", "passed"]);
    expect(gate4?.evidence.candidate.map((e) => e.result)).toEqual(["passed", "passed"]);
    for (const e of [...(gate4?.evidence.baseline ?? []), ...(gate4?.evidence.candidate ?? [])]) {
      expect(store.getVersion(e.evaluation)?.record.kind).toBe("evaluation");
    }
  });
});

describe("a conflicting source version", () => {
  test("never counts as another execution, and is flagged; the first-stored version is used unless selected", async () => {
    const store = workspace.open();
    const c = await importCorrection(store, workspace.directory());
    const copy = copySource(c.before.location, workspace.directory());
    alterSource(copy);
    const conflicted = await importFromAdapter(store, referenceAdapter, { location: copy });
    expect(conflicted.conflicts).toBeGreaterThan(0);

    const report = compare(store, c.beforeOriginal, c.afterReviewed);
    expect(report.baseline.coverage.units.observed).toMatchObject({ trials: 50, completed: 50, failed: 0 });
    expect(report.baseline.execution.outcomes.trials).toBe(50);
    expect(report.baseline.execution.calls.calls).toBe(50);
    const flag = flagsOf(report, "conflicting_versions").find((f) => f.side === "baseline");
    expect(flag).toMatchObject({ severity: "incomplete" });
    expect(flag?.message).toMatch(/first-stored version was read/);

    // Selecting the other stored version reads it, still as one trial, and says its evaluation judged another version.
    const altered = store
      .listObservations({
        run: { suite: "answers", key: { scheme: "native", runId: c.before.runId } },
        armId: "A0-current",
      })
      .find((o) => o.conflict);
    if (altered === undefined || altered.versions[1] === undefined)
      throw new Error("expected a conflicted trial");
    const selected = compare(store, c.beforeOriginal, c.afterReviewed, {
      select: { [altered.identity]: altered.versions[1].id },
    });
    expect(selected.baseline.coverage.units.observed).toMatchObject({ trials: 50, completed: 49, failed: 1 });
    expect(flagsOf(selected, "evaluation_of_other_version")[0]?.side).toBe("baseline");
  });
});
