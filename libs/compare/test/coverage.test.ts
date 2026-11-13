import { describe, expect, test } from "bun:test";
import { directPopulation } from "@assay/testing";
import type { DirectOptions } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import type { ComparisonPolicy } from "../src/index";
import { caseOf, compareDirect, flagsOf, importDirect } from "./support";

// Coverage states, denominators, alignment classes, and replay lineage, on populations built directly so
// that each state exists exactly where the test says. They are imported into a real SQLite store.

const workspace = useWorkspace("demo");

describe("coverage states and denominators", () => {
  test("counts units and criterion results by state, each against an explicit denominator", () => {
    const store = workspace.open();
    const base = directPopulation({
      runId: "base",
      expectedTrials: 10,
      cases: [
        {
          id: "c1",
          trials: [{ results: { g1: "passed", g2: "failed" } }, { results: { g1: "passed", g2: "failed" } }],
        },
        { id: "c2", trials: [{ outcome: "failed" }] },
        { id: "c3", trials: [{}] },
        { id: "c4", trials: [{ outcome: "skipped" }] },
        {
          id: "c5",
          trials: [{ results: { g1: "inapplicable", g2: "error" } }, { results: { g1: "not_evaluated" } }],
        },
      ],
    });
    const cand = directPopulation({
      runId: "cand",
      cases: ["c1", "c2", "c3", "c4", "c5"].map((id) => ({
        id,
        trials: [{ results: { g1: "passed", g2: "passed" } }],
      })),
    });
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand);

    expect(report.baseline.coverage.units).toEqual({
      expected: { state: "known", value: 10 },
      observed: { trials: 7, completed: 5, failed: 1, skipped: 1, interrupted: 0 },
      assessed: 4,
      unassessed: 6,
      observedUnassessed: 3,
      notObserved: 3,
      reused: 0,
      unresolved: 0,
    });
    const criteria = report.baseline.coverage.criteria;
    expect(criteria.byCriterion.map((c) => c.criterion)).toEqual(["g1", "g2"]);
    // Each tally sums to the evaluations it covers, so no state hides in another.
    expect(criteria.byCriterion[0]).toMatchObject({
      evaluations: 4,
      tally: { passed: 2, notMet: 0, failed: 0, unevaluated: 1, inapplicable: 1, missing: 0 },
    });
    expect(criteria.byCriterion[1]).toMatchObject({
      evaluations: 4,
      tally: { passed: 0, notMet: 2, failed: 1, unevaluated: 0, inapplicable: 0, missing: 1 },
    });
    expect(criteria.total).toEqual({
      passed: 2,
      notMet: 2,
      failed: 1,
      unevaluated: 1,
      inapplicable: 1,
      missing: 1,
    });
    expect(report.baseline.coverage.review).toMatchObject({ status: "pending", pendingReview: 1 });
    expect(flagsOf(report, "units_unassessed")[0]).toMatchObject({
      side: "baseline",
      severity: "incomplete",
    });
    expect(flagsOf(report, "units_failed")[0]).toMatchObject({ side: "baseline" });
    expect(flagsOf(report, "units_failed").map((f) => f.side)).toEqual(["baseline"]);
    expect(report.candidate.coverage.units).toMatchObject({
      assessed: 5,
      unassessed: 0,
      observedUnassessed: 0,
    });
  });

  test("tells failed, unassessed, and both-assessed cases apart over the shared cases", () => {
    const store = workspace.open();
    const base = directPopulation({
      runId: "base",
      cases: [
        { id: "c1", trials: [{ results: { g: "passed" } }] },
        { id: "c2", trials: [{ outcome: "failed" }] },
        { id: "c3", trials: [{}] },
        { id: "c4", trials: [{ outcome: "skipped" }] },
        { id: "c5", trials: [{ results: { g: "passed" } }] },
      ],
    });
    const cand = directPopulation({
      runId: "cand",
      cases: ["c1", "c2", "c3", "c4", "c5"].map((id) => ({ id, trials: [{ results: { g: "passed" } }] })),
    });
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand);

    if (report.alignment.state !== "available") throw new Error("expected an alignment");
    expect(report.alignment.cases.shared).toBe(5);
    expect(report.alignment.pairs).toEqual({ bothAssessed: 2, failed: 1, unassessed: 2 });
    expect(caseOf(report, "c2")).toMatchObject({ pairCoverage: "failed" });
    expect(caseOf(report, "c2").baseline?.status).toBe("failed");
    expect(caseOf(report, "c3").baseline?.status).toBe("unassessed");
    expect(caseOf(report, "c4").baseline?.status).toBe("skipped");
  });
});

describe("alignment classes", () => {
  const cases = (digests: Record<string, string | null | undefined>) =>
    Object.entries(digests).map(([id, digest]) => ({
      id,
      ...(digest === undefined ? {} : { digest }),
      trials: [{ results: { g: "passed" as const } }],
    }));

  test("classifies each case key, and the classes add up to the union", () => {
    const store = workspace.open();
    const base = directPopulation({
      runId: "base",
      covers: ["input"],
      cases: cases({ same: undefined, moved: "x", noDigest: "y", onlyBase: undefined }),
    });
    const cand = directPopulation({
      runId: "cand",
      covers: ["input"],
      cases: cases({ same: undefined, moved: "x2", noDigest: null, onlyCand: undefined }),
    });
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand);

    if (report.alignment.state !== "available") throw new Error("expected an alignment");
    const a = report.alignment;
    expect([
      a.matched,
      a.changedInput,
      a.changedIdentity,
      a.sameId,
      a.unmatchedBaseline,
      a.unmatchedCandidate,
    ]).toEqual([1, 1, 0, 1, 1, 1]);
    expect(
      a.matched + a.changedInput + a.changedIdentity + a.sameId + a.unmatchedBaseline + a.unmatchedCandidate,
    ).toBe(a.cases.union);
    expect(caseOf(report, "noDigest")).toMatchObject({ alignment: "same_id", inputEquivalence: "unknown" });
    expect(caseOf(report, "same")).toMatchObject({ alignment: "matched", inputEquivalence: "established" });
    expect(caseOf(report, "moved")).toMatchObject({
      alignment: "changed_input",
      inputEquivalence: "changed",
    });
    expect(caseOf(report, "onlyBase")).toMatchObject({ alignment: "unmatched_baseline", candidate: null });
    expect(caseOf(report, "onlyCand")).toMatchObject({ alignment: "unmatched_candidate", baseline: null });
    expect(flagsOf(report, "same_id_only")[0]?.message).toMatch(/same id is not evidence of the same input/);
  });

  test("a matching digest does not establish the same input when the adapter does not say what it covers", () => {
    const store = workspace.open();
    const make = (runId: string) =>
      directPopulation({ runId, covers: null, cases: cases({ a: undefined, b: "x" }) });
    const base = make("base");
    const cand = directPopulation({ runId: "cand", covers: null, cases: cases({ a: undefined, b: "x2" }) });
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand);

    expect(caseOf(report, "a")).toMatchObject({ alignment: "matched", inputEquivalence: "unknown" });
    // A different digest with no declaration cannot be called a changed input.
    expect(caseOf(report, "b")).toMatchObject({ alignment: "changed_identity", inputEquivalence: "unknown" });
  });

  test("does not match across suites", () => {
    const store = workspace.open();
    const base = directPopulation({ runId: "base", suite: "answers", cases: cases({ a: undefined }) });
    const cand = directPopulation({ runId: "cand", suite: "extraction", cases: cases({ a: undefined }) });
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand);

    expect(report.alignment).toMatchObject({ state: "unavailable" });
    expect(report.cases).toEqual([]);
    expect(flagsOf(report, "suite_differs")[0]).toMatchObject({ severity: "incomparable" });
    expect(report.comparability.status).toBe("incomparable");
  });
});

describe("replayed and reused observations", () => {
  test("link to what they derive from and add no independent repetition, observation, or spend", () => {
    const store = workspace.open();
    const base = directPopulation({
      runId: "base",
      cases: [
        { id: "r1", trials: [{ results: { g: "passed" } }] },
        { id: "r2", trials: [{ results: { g: "passed" } }] },
      ],
    });
    const cand = directPopulation({
      runId: "cand",
      cases: [
        // The second observation replays the first: same result, no new repetition.
        {
          id: "r1",
          trials: [{ results: { g: "passed" } }, { replaysRepetition: 0, results: { g: "passed" } }],
        },
        // The only assessed observation is a replay of an observation nobody assessed.
        { id: "r2", trials: [{}, { replaysRepetition: 0, results: { g: "passed" } }] },
      ],
    });
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand);

    const r1 = caseOf(report, "r1");
    expect(r1.candidate?.repetitions).toEqual({ observed: 2, assessed: 1, reused: 1, failed: 0 });
    expect(r1.criteria[0]?.candidate).toMatchObject({ passed: 1 });
    const [original, replay] = r1.candidate?.evidence ?? [];
    expect(original).toMatchObject({ independent: true, derivedFrom: null, origin: "mock" });
    expect(replay).toMatchObject({
      independent: false,
      origin: "replay",
      derivedFrom: original?.observation,
    });

    const r2 = caseOf(report, "r2");
    expect(r2.candidate?.status).toBe("reused_only");
    expect(r2.pairCoverage).toBe("unassessed");
    expect(r2.criteria).toEqual([]);

    expect(report.candidate.coverage.units.reused).toBe(2);
    expect(report.candidate.execution.calls).toMatchObject({
      calls: 4,
      billedUsd: 0,
      byOrigin: { replay: 2 },
    });
    expect(flagsOf(report, "replay_lineage")[0]).toMatchObject({ side: "candidate", severity: "note" });
  });

  test("withholds a label from a case whose only assessed observation is a replay", () => {
    const store = workspace.open();
    const base = directPopulation({
      runId: "base",
      cases: [{ id: "r", trials: [{ results: { g: "failed" } }] }],
    });
    const cand = directPopulation({
      runId: "cand",
      cases: [{ id: "r", trials: [{}, { replaysRepetition: 0, results: { g: "passed" } }] }],
    });
    importDirect(store, base, cand);
    const policy: ComparisonPolicy = { id: "p", version: "1", criterion: () => ({ label: "improved" }) };
    const entry = caseOf(compareDirect(store, base, cand, { policy }), "r");

    expect(entry.label).toBeNull();
    expect(entry.labelWithheld).toMatch(/the candidate is reused_only/);
  });
});

describe("labels under a policy", () => {
  test("reaches the policy only for cases whose input and rules are comparable, and labels what it returns", () => {
    const store = workspace.open();
    const trial = (results: Record<string, "passed" | "failed" | "not_evaluated">) => ({
      trials: [{ results }],
    });
    const base = directPopulation({
      runId: "base",
      covers: ["input"],
      cases: [
        { id: "up", ...trial({ g1: "failed" }) },
        { id: "down", ...trial({ g1: "passed" }) },
        { id: "same", ...trial({ g1: "passed" }) },
        { id: "mixed", ...trial({ g1: "passed", g2: "failed" }) },
        { id: "moved", digest: "a", ...trial({ g1: "passed" }) },
        { id: "noDigest", digest: "b", ...trial({ g1: "passed" }) },
        { id: "pending", ...trial({ g1: "not_evaluated" }) },
        { id: "pendingLater", ...trial({ g1: "passed" }) },
        { id: "gone", ...trial({ g1: "passed" }) },
      ],
    });
    const cand = directPopulation({
      runId: "cand",
      covers: ["input"],
      cases: [
        { id: "up", ...trial({ g1: "passed" }) },
        { id: "down", ...trial({ g1: "failed" }) },
        { id: "same", ...trial({ g1: "passed" }) },
        { id: "mixed", ...trial({ g1: "failed", g2: "passed" }) },
        { id: "moved", digest: "a2", ...trial({ g1: "passed" }) },
        { id: "noDigest", digest: null, ...trial({ g1: "passed" }) },
        { id: "pending", ...trial({ g1: "passed" }) },
        { id: "pendingLater", ...trial({ g1: "not_evaluated" }) },
      ],
    });
    importDirect(store, base, cand);
    const asked: string[] = [];
    const policy: ComparisonPolicy = {
      id: "pass-count",
      version: "2",
      criterion: ({ caseKey, criterion, baseline, candidate }) => {
        asked.push(`${caseKey}/${criterion}`);
        return {
          label:
            candidate.passed > baseline.passed
              ? "improved"
              : candidate.passed < baseline.passed
                ? "regressed"
                : "unchanged",
        };
      },
    };
    const report = compareDirect(store, base, cand, { policy });

    expect(report.labels).toMatchObject({ state: "available", reasons: [], scorerDifference: null });
    expect(report.policy).toEqual({ id: "pass-count", version: "2", settings: null });
    expect(asked).toEqual(["down/g1", "mixed/g1", "mixed/g2", "same/g1", "up/g1"]);
    expect(caseOf(report, "up").label).toBe("improved");
    expect(caseOf(report, "down").label).toBe("regressed");
    expect(caseOf(report, "same").label).toBe("unchanged");
    expect(caseOf(report, "mixed")).toMatchObject({
      label: "mixed",
      labelBasis: { labelled: 2, withheld: 0 },
    });
    expect(caseOf(report, "moved").labelWithheld).toMatch(/input changed/);
    expect(caseOf(report, "noDigest").labelWithheld).toMatch(/only the case id matches/);
    expect(caseOf(report, "gone").labelWithheld).toMatch(/baseline side only/);
    const pending = caseOf(report, "pending");
    expect(pending.label).toBeNull();
    expect(pending.criteria[0]?.labelWithheld).toMatch(/no verdict on the baseline \(unevaluated 1\)/);
    expect(caseOf(report, "pendingLater").criteria[0]?.labelWithheld).toMatch(
      /no verdict on the candidate \(unevaluated 1\)/,
    );
  });

  test("lets the policy decline a comparison, with its reason reported", () => {
    const store = workspace.open();
    const side = (runId: string, passed: "passed" | "failed") =>
      directPopulation({ runId, cases: [{ id: "c", trials: [{ results: { g: passed } }] }] });
    const base = side("base", "failed");
    const cand = side("cand", "passed");
    importDirect(store, base, cand);
    const policy: ComparisonPolicy = {
      id: "p",
      version: "1",
      criterion: () => ({ comparable: false, reason: "g is calibrated on a different scale" }),
    };
    const criterion = caseOf(compareDirect(store, base, cand, { policy }), "c").criteria[0];
    expect(criterion).toMatchObject({ label: null, changed: true });
    expect(criterion?.labelWithheld).toBe(
      "not comparable under the policy: g is calibrated on a different scale",
    );
  });
});

describe("what makes a comparison flagged", () => {
  const one = (extra: Partial<DirectOptions> & { runId: string }) =>
    directPopulation({ cases: [{ id: "c", trials: [{ results: { g: "passed" } }] }], ...extra });

  test("a differing scorer is incomparable; a differing expectation version or dataset is incomplete, and a differing repetition count a note, when cases are paired", () => {
    const store = workspace.open();
    const base = directPopulation({
      runId: "base",
      cases: [{ id: "c", trials: [{ results: { g: "passed" } }, { results: { g: "passed" } }] }],
    });
    const cand = directPopulation({
      runId: "cand",
      commit: "other01",
      expectationVersion: "expectations-v2",
      dataset: "other-set",
      cases: [{ id: "c", trials: [{ results: { g: "passed" } }] }],
    });
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand);

    const severities = Object.fromEntries(report.comparability.flags.map((f) => [f.code, f.severity]));
    expect(severities).toMatchObject({
      expectation_version_differs: "incomplete",
      scorer_differs: "incomparable",
      dataset_differs: "incomplete",
      repetitions_differ: "note",
    });
    expect(report.comparability.status).toBe("incomparable");
    // The report still reports what it can.
    expect(report.alignment).toMatchObject({ state: "available", matched: 1 });
  });

  test("an unattributed scorer is not shown to be the same scorer", () => {
    const store = workspace.open();
    const base = one({ runId: "base", commit: null });
    const cand = one({ runId: "cand", commit: null });
    importDirect(store, base, cand);
    const policy: ComparisonPolicy = { id: "p", version: "1", criterion: () => ({ label: "improved" }) };
    const report = compareDirect(store, base, cand, { policy });

    expect(flagsOf(report, "scorer_attribution_unknown")[0]).toMatchObject({ severity: "incomplete" });
    expect(report.labels.state).toBe("withheld");
    expect(caseOf(report, "c").label).toBeNull();
  });

  test("identical, fully assessed sides are clear", () => {
    const store = workspace.open();
    const base = one({ runId: "base" });
    const cand = one({ runId: "cand" });
    importDirect(store, base, cand);
    const report = compareDirect(store, base, cand);

    expect(report.comparability).toMatchObject({ status: "clear" });
    expect(report.comparability.flags.filter((f) => f.severity !== "note")).toEqual([]);
  });
});
