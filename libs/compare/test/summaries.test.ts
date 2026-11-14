import { describe, expect, test } from "bun:test";
import { lockedEvaluation, summaryComparisonRow } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { compare } from "../src/index";
import type { ComparisonPolicy } from "../src/index";
import { flagCodes, flagsOf } from "./support";

// Aggregate-only evidence: a source that keeps a run and an assessment per summary row, with no
// observations, no members, and no expected trial count. The records are built the way an adapter for
// such a source emits them (see the fixture builders) and stored in a real SQLite store.

const workspace = useWorkspace("demo");

// A project's rules for the summary rows: the direction of each metric is the record's own, and every
// row is scored by the same comparison command, which the project can say and the records cannot.
const rowPolicy: ComparisonPolicy = {
  id: "quality-rows",
  version: "1",
  acceptScorerDifference: ({ differences }) =>
    differences.every((d) => d === "scorer_attribution_unknown")
      ? { accepted: true, reason: "every row is scored by the same comparison command" }
      : { accepted: false, reason: "a scorer other than the comparison command" },
  metric: ({ baseline }) => ({
    direction: baseline.direction === "unknown" ? "not_directional" : baseline.direction,
  }),
};

describe("a summaries-only source", () => {
  test("reports per-case overlap as unavailable, a stated limit and not an error", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({ sequence: 2 });
    store.importRecords([...a.records, ...b.records]);
    const report = compare(store, a.assessment, b.assessment);

    expect(report.alignment.state).toBe("unavailable");
    if (report.alignment.state === "unavailable") {
      expect(report.alignment.reason).toMatch(/stated limit of the evidence, not an error/);
    }
    expect(report.cases).toEqual([]);
    expect(flagsOf(report, "per_case_data_unavailable").map((f) => [f.side, f.severity])).toEqual([
      ["baseline", "incomplete"],
      ["candidate", "incomplete"],
    ]);
    // The warning each source run states travels with the comparison.
    expect(flagsOf(report, "run_warning").map((f) => [f.side, f.message.split(":")[0]])).toEqual([
      ["baseline", "per_case_data_unavailable"],
      ["candidate", "per_case_data_unavailable"],
    ]);
  });

  test("defines its coverage states: units unavailable, metrics computed or uncomputable, never zero", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1, metrics: { over_keep_rate: null } });
    store.importRecords(a.records);
    const report = compare(store, a.assessment, a.assessment);

    expect(report.baseline.coverage).toEqual({
      perCase: "unavailable",
      units: {
        expected: { state: "missing", reason: expect.stringContaining("per-case") },
        observed: { trials: 0, completed: 0, failed: 0, skipped: 0, interrupted: 0 },
        assessed: 0,
        unassessed: null,
        observedUnassessed: 0,
        notObserved: null,
        reused: 0,
        unresolved: 0,
      },
      criteria: {
        total: { passed: 0, notMet: 0, failed: 0, unevaluated: 0, inapplicable: 0, missing: 0 },
        byCriterion: [],
      },
      review: { status: "not_needed", pendingReview: 0, original: 0, amended: 0, carriedForward: 0 },
      metrics: { computed: 6, uncomputable: 1, uncomputableNames: ["over_keep_rate"] },
    });
    expect(flagsOf(report, "uncomputable_metrics")[0]?.message).toMatch(/uncomputable is not zero/);
  });

  test("compares aggregate metrics when both rows share one context, without using direction or labels", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({
      sequence: 2,
      metrics: { keep_agreement_confident: 0.95, safe_deferral_rate: 0.15, over_keep_rate: null },
    });
    store.importRecords([...a.records, ...b.records]);
    const report = compare(store, a.assessment, b.assessment);

    const metric = (name: string) => report.metrics.find((m) => m.name === name);
    expect(metric("keep_agreement_confident")).toMatchObject({
      state: "compared",
      delta: 0.05,
      label: null,
      direction: null,
    });
    expect(metric("safe_deferral_rate")).toMatchObject({ state: "compared", delta: 0.05, label: null });
    // A rate the source stored as null is uncomputable, not zero: no delta, and the reason says why.
    expect(metric("over_keep_rate")).toMatchObject({
      state: "withheld",
      delta: null,
      candidate: { state: "uncomputable" },
      baseline: { state: "computed", value: 0.05 },
    });
    expect(metric("over_keep_rate")?.reason).toMatch(/uncomputable on the candidate/);
    expect(metric("confident_keep")).toMatchObject({ delta: 0 });
    // The record's own direction is shown, but without a policy it is not used.
    expect(metric("safe_deferral_rate")?.definition.baseline?.direction).toBe("lower_is_better");
    expect(JSON.stringify(report)).not.toContain('"improved"');
    expect(JSON.stringify(report)).not.toContain('"regressed"');
    expect(report.comparability.status).toBe("incomplete");
    expect(flagCodes(report)).not.toContain("context_differs");
  });

  test("uses a metric's direction only through a policy, which here also vouches for an unattributed scorer", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({
      sequence: 2,
      metrics: { keep_agreement_confident: 0.95, safe_deferral_rate: 0.15, over_keep_rate: null },
    });
    store.importRecords([...a.records, ...b.records]);
    const report = compare(store, a.assessment, b.assessment, { policy: rowPolicy });

    expect(report.policy).toEqual({ id: "quality-rows", version: "1", settings: null });
    expect(report.labels.state).toBe("available");
    const metric = (name: string) => report.metrics.find((m) => m.name === name);
    expect(metric("keep_agreement_confident")).toMatchObject({
      label: "improved",
      direction: "higher_is_better",
    });
    expect(metric("safe_deferral_rate")).toMatchObject({ label: "regressed", direction: "lower_is_better" });
    expect(metric("unsafe_rejection_count")).toMatchObject({ label: "unchanged" });
    expect(metric("confident_keep")).toMatchObject({ label: "unchanged" });
    expect(metric("over_keep_rate")).toMatchObject({ label: null });
    expect(metric("over_keep_rate")?.labelWithheld).toMatch(/uncomputable/);
  });

  test("withholds labels when the policy does not vouch for the scorer", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({ sequence: 2, metrics: { keep_agreement_confident: 0.95 } });
    store.importRecords([...a.records, ...b.records]);
    const { acceptScorerDifference: _accepts, ...silent } = rowPolicy;
    const report = compare(store, a.assessment, b.assessment, { policy: silent });

    expect(report.labels.state).toBe("withheld");
    expect(report.metrics.every((m) => m.label === null)).toBe(true);
    expect(report.metrics.find((m) => m.name === "keep_agreement_confident")?.delta).toBe(0.05);
  });

  test("flags rows from different contexts and does not compare their metrics", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({
      sequence: 2,
      context: { provider_id: "provider-b", prompt_version: "prompt-v2" },
    });
    store.importRecords([...a.records, ...b.records]);
    const report = compare(store, a.assessment, b.assessment, { policy: rowPolicy });

    const flag = flagsOf(report, "context_differs")[0];
    expect(flag).toMatchObject({
      severity: "incomparable",
      details: { keys: ["prompt_version", "provider_id"] },
    });
    expect(report.comparability.status).toBe("incomparable");
    for (const m of report.metrics) {
      expect(m).toMatchObject({ state: "withheld", delta: null, label: null });
      expect(m.reason).toMatch(/compared only under one established context/);
    }
  });

  test("flags rows that differ in fixture revision or manifest", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({ sequence: 2, context: { revision: 4 } });
    const c = summaryComparisonRow({ sequence: 3, context: { manifest_digest: "f".repeat(64) } });
    store.importRecords([...a.records, ...b.records, ...c.records]);

    for (const other of [b, c]) {
      const report = compare(store, a.assessment, other.assessment);
      expect(flagCodes(report)).toContain("expectation_version_differs");
      expect(report.comparability.status).toBe("incomparable");
      expect(report.metrics.every((m) => m.state === "withheld")).toBe(true);
    }
  });
});

describe("rows that differ in exactly one stated part of their context", () => {
  // Each part a comparison row states (the fixture revision, the manifest digest, the prompt version,
  // the provider) is enough alone: the sides are flagged incomparable and no metric is compared.
  test.each([
    ["fixture revision", { revision: 4 }, "expectation_version_differs"],
    ["manifest digest", { manifest_digest: "e".repeat(64) }, "expectation_version_differs"],
    ["prompt version", { prompt_version: "prompt-v2" }, "context_differs"],
    ["provider", { provider_id: "provider-b" }, "context_differs"],
  ] as const)("a different %s is incomparable, with the metrics withheld", (_part, context, code) => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({ sequence: 2, context });
    store.importRecords([...a.records, ...b.records]);
    const report = compare(store, a.assessment, b.assessment, { policy: rowPolicy });

    expect(report.comparability.status).toBe("incomparable");
    expect(flagCodes(report)).toContain(code);
    expect(report.alignment.state).toBe("unavailable");
    expect(report.metrics.length).toBeGreaterThan(0);
    for (const m of report.metrics) expect(m).toMatchObject({ state: "withheld", delta: null, label: null });
  });

  // Two rows that name the same source run id (one run compared again, under another context) are two
  // stored rows with their own run keys. Compare knows nothing of the source's run id, so it neither
  // joins them as one run nor says they are one execution measured twice; what it does say is that the
  // contexts differ, and it withholds the metrics. The source's run id is in each run's configuration
  // only (it is not shown by the CLI's text report).
  test("rows that share the source's run id but differ in context are still incomparable, as two rows", () => {
    const store = workspace.open();
    const a = summaryComparisonRow({ sequence: 1, sourceRunId: "source-run-9" });
    const b = summaryComparisonRow({
      sequence: 2,
      sourceRunId: "source-run-9",
      context: { prompt_version: "prompt-v2" },
    });
    store.importRecords([...a.records, ...b.records]);
    const report = compare(store, a.assessment, b.assessment);

    expect(report.baseline.run.id).not.toBe(report.candidate.run.id);
    expect(report.comparability.status).toBe("incomparable");
    expect(flagsOf(report, "context_differs")[0]?.details).toMatchObject({ keys: ["prompt_version"] });
    expect(report.metrics.every((m) => m.state === "withheld")).toBe(true);
    // Nothing in the flags claims a second execution, a rerun, or a shared one.
    expect(JSON.stringify(report.comparability)).not.toMatch(/re-?run|second execution|same run/i);
  });
});

describe("a locked evaluation", () => {
  test("compares its arms under their shared protocol and carries the protocol's warning", () => {
    const store = workspace.open();
    const locked = lockedEvaluation();
    store.importRecords(locked.records);
    const report = compare(store, locked.baseline, locked.candidate, { policy: rowPolicy });

    expect(report.baseline.arm?.armId).toBe("set-v1");
    expect(report.candidate.arm?.armId).toBe("candidate");
    expect(report.baseline.settings).toMatchObject({
      protocol: { kind: "locked_evaluation", generic_rescore: "refused" },
    });
    expect(report.alignment.state).toBe("unavailable");
    expect(flagCodes(report)).not.toContain("protocol_differs");
    // The arms share one run, so its warnings are stated once, for both.
    expect(flagsOf(report, "run_warning").map((f) => [f.side, f.message.split(":")[0]])).toEqual([
      ["both", "locked_evaluation_protocol"],
      ["both", "per_case_data_unavailable"],
    ]);
    expect(report.metrics.find((m) => m.name === "event_macro_exact_recovery")).toMatchObject({
      state: "compared",
      delta: 0.1,
      label: "improved",
    });
    expect(report.metrics.find((m) => m.name === "newly_damaged_set_count")).toMatchObject({
      delta: 1,
      label: "regressed",
    });
    expect(report.metrics.find((m) => m.name === "matched_event_count")).toMatchObject({
      label: "unchanged",
    });
  });

  test("is not compared with a comparison row: different suites", () => {
    const store = workspace.open();
    const locked = lockedEvaluation();
    const row = summaryComparisonRow({ sequence: 1 });
    store.importRecords([...locked.records, ...row.records]);
    const report = compare(store, row.assessment, locked.candidate);

    expect(flagsOf(report, "suite_differs")).toHaveLength(1);
    expect(report.metrics.every((m) => m.state === "withheld")).toBe(true);
  });
});
