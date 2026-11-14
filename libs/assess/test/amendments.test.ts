import { describe, expect, test } from "bun:test";
import { compare } from "@assay/compare";
import type {
  AnyRecord,
  AssessmentRecord,
  EvaluationRecord,
  ReassessmentAttempt,
  SourceRecord,
} from "@assay/records";
import { importFromAdapter, referenceAdapter, writeFrameworkRun } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { DispatchRefusedError, InvalidAssessOutputError, recordAssessment, rescore } from "../src/index";
import { WHEN, importRun, lockedTransform, originalOf, rescoreRequest } from "./support";

const workspace = useWorkspace("demo");

describe("human review amendments created after import", () => {
  test("add a reviewed population and keep the earlier assessment and its evaluations unchanged and selectable", async () => {
    const store = workspace.open();
    const { built, original } = await importRun(store, workspace.directory(), { runId: "run-9" });
    const originalRecord = store.getVersion(original)?.record as AssessmentRecord;
    const originalEvaluations = store.listEvaluations().map((e) => ({ id: e.id, record: e.record }));
    const before = store.counts();
    expect(originalEvaluations).toHaveLength(6);

    // A reviewer works on the project's files afterwards; the run is imported again from where it now is.
    const reviewed = writeFrameworkRun(workspace.directory(), {
      runId: "run-9",
      arms: ["A0-base"],
      scenarios: 3,
      repetitions: 2,
      git: { commit: "aaa1111", dirty: false, changedPaths: [] },
      reviews: [() => true],
    });
    expect(reviewed.reviewRounds).toBe(1);
    const report = await importFromAdapter(store, referenceAdapter, { location: reviewed.location });

    // Only what is new was stored: six amendments and the reviewed population. Nothing conflicted,
    // not even the source, because a review round is not a change to what was executed.
    expect(report.conflicts).toBe(0);
    expect(report.stored).toBe(7);
    const after = store.counts();
    expect(after.evaluation.identities).toBe(before.evaluation.identities + 6);
    expect(after.assessment.identities).toBe(before.assessment.identities + 1);
    for (const kind of ["source", "run", "observation", "artifact", "evaluation", "assessment"] as const) {
      expect(after[kind].conflicts).toBe(0);
    }
    expect(after.observation.identities).toBe(before.observation.identities);

    // The earlier assessment and every earlier judgment are exactly as they were, and still selectable.
    expect(store.getVersion(original)?.record).toEqual(originalRecord);
    expect(
      store
        .listAssessments()
        .map((a) => a.record.label)
        .sort(),
    ).toEqual(["original", "reviewed-1"]);
    for (const earlier of originalEvaluations) {
      expect(store.getVersion(earlier.id)?.record).toEqual(earlier.record);
    }
    const reviewedAssessment = store.getVersion(originalOf(store, built, "reviewed-1"))
      ?.record as AssessmentRecord;
    expect(reviewedAssessment.supersedes).toBe(original);
    expect(reviewedAssessment.members.every((m) => m.basis === "amended")).toBe(true);
    for (const member of reviewedAssessment.members) {
      const amendment = store.getVersion(member.evaluation)?.record as EvaluationRecord;
      expect(amendment.evaluator.kind).toBe("human");
      expect(originalEvaluations.map((e) => e.id)).toContain(amendment.supersedes as never);
    }

    // Both populations compare, and the report says that review coverage differs.
    const comparison = compare(store, original, originalOf(store, built, "reviewed-1"));
    expect(comparison.comparability.flags.map((f) => f.code)).toContain("review_coverage_differs");
  });

  test("a rescore of the reviewed population leaves the review, the original, and their evaluations where they were", async () => {
    const store = workspace.open();
    const { built } = await importRun(store, workspace.directory(), {
      runId: "run-8",
      reviews: [() => true],
    });
    const reviewed = originalOf(store, built, "reviewed-1");
    const before = JSON.stringify(store.counts());
    const outcome = await rescore(
      store,
      referenceAdapter,
      rescoreRequest(reviewed, { label: "after-review" }),
    );
    expect(outcome.basis).toBe(reviewed);
    const after = store.counts();
    expect(after.assessment.identities).toBe(JSON.parse(before).assessment.identities + 1);
    expect(after.evaluation.conflicts).toBe(0);
    expect(store.getVersion(reviewed)).toBeDefined();
    expect(store.getVersion(originalOf(store, built))).toBeDefined();
  });
});

describe("recording an assessment that was computed elsewhere", () => {
  async function computed() {
    const source = workspace.open();
    const root = workspace.directory();
    const imported = await importRun(source, root, { runId: "run-7" });
    const outcome = await rescore(source, referenceAdapter, rescoreRequest(imported.original));
    const assessment = source.getVersion(outcome.assessment)?.record as AssessmentRecord;
    const records: AnyRecord[] = [
      ...assessment.members.map((m) => source.getVersion(m.evaluation)?.record as EvaluationRecord),
      assessment,
    ].map(({ source: _link, ...rest }) => rest as AnyRecord);
    return { imported, root, outcome, records };
  }

  test("goes through the same permission check, verification, and checks, and leaves an attempt record naming who recorded it", async () => {
    const { imported, outcome, records } = await computed();
    const other = workspace.open();
    await importFromAdapter(other, referenceAdapter, { location: imported.built.location });

    const recorded = await recordAssessment(
      other,
      { name: "hand-computed", version: "0.1", system: "refbench" },
      { ...rescoreRequest(imported.original), assessedAt: WHEN, records },
    );

    // The same evidence in another store gives the same record ids: the assessment is its content.
    expect(recorded.assessment).toBe(outcome.assessment);
    expect(recorded.evaluations).toBe(6);
    const attempt = other.getVersion(recorded.attempt)?.record as SourceRecord;
    expect(attempt.attempt.adapter).toEqual({ name: "hand-computed", version: "0.1" });
    expect(attempt.attempt.operation).toMatchObject({
      name: "record",
      decision: "allowed",
      spend: { state: "not_required" },
    });
    expect((attempt.attempt.operation as ReassessmentAttempt).artifacts).toHaveLength(6);

    const again = await recordAssessment(
      other,
      { name: "hand-computed", version: "0.1", system: "refbench" },
      { ...rescoreRequest(imported.original), records },
    );
    expect(again.report.stored).toBe(0);
  });

  test("is refused when the protocol forbids it, and when the records are not a new assessment of the run", async () => {
    const { imported, records } = await computed();
    const locked = workspace.open();
    const lockedRun = await importRun(locked, workspace.directory(), { runId: "run-7" }, lockedTransform);
    const producer = { name: "hand-computed", version: "0.1", system: "refbench" };
    await expect(
      recordAssessment(locked, producer, { ...rescoreRequest(lockedRun.original), records }),
    ).rejects.toBeInstanceOf(DispatchRefusedError);

    const open = workspace.open();
    await importFromAdapter(open, referenceAdapter, { location: imported.built.location });
    const other = records.map((r) =>
      r.kind === "assessment" ? { ...r, run: { scheme: "native" as const, runId: "elsewhere" } } : r,
    );
    await expect(
      recordAssessment(open, producer, { ...rescoreRequest(imported.original), records: other }),
    ).rejects.toBeInstanceOf(InvalidAssessOutputError);
  });
});
