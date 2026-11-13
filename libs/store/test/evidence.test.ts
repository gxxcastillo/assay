import { describe, expect, test } from "bun:test";
import { identityKey, known, recordId } from "@assay/records";
import type { AnyRecord, AssessmentRecord, EvaluationRecord, ObservationRecord } from "@assay/records";
import { ImportRejectedError, RunFinalizedError } from "../src/index";
import type { RunRef, Versioned } from "../src/index";
import { BILLED_PER_CALL, legacyUnit, unit } from "./fixtures";
import { useWorkspace } from "./helpers";

const workspace = useWorkspace();
const RUN: RunRef = { suite: "answers", key: { scheme: "native", runId: "run-1" } };

/** Billed cost of the observations a list returns, which is how a caller totals spend. */
const spend = (observations: Versioned<ObservationRecord>[]): number =>
  observations.reduce(
    (sum, o) => sum + o.record.calls.reduce((s, c) => s + (c.cost.basis === "billed" ? c.cost.usd : 0), 0),
    0,
  );

const outcomeOf = (entry: { record: AnyRecord } | undefined): string | undefined =>
  entry?.record.kind === "observation" ? entry.record.outcome : undefined;

describe("importing and reading evidence", () => {
  test("keeps a run's arms separately selectable with their identities", () => {
    const store = workspace.open();
    const imported = unit();
    store.importRecords(imported.records);

    const runs = store.listRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.ref).toEqual(RUN);
    expect(runs[0]?.status).toMatchObject({ phase: "final", completion: "completed" });

    const baseline = store.listObservations({ run: RUN, armId: "baseline" });
    const candidate = store.listObservations({ run: RUN, armId: "candidate" });
    const all = store.listObservations({ run: RUN });
    expect(baseline.map((o) => o.record.key)).toEqual([
      { scheme: "native", runId: "run-1", armId: "baseline", scenarioId: "s1", repetition: 0 },
      { scheme: "native", runId: "run-1", armId: "baseline", scenarioId: "s2", repetition: 0 },
    ]);
    expect(candidate).toHaveLength(2);
    expect(all).toHaveLength(4);
    expect(
      store.listObservations({ run: { suite: "answers", key: { scheme: "native", runId: "other" } } }),
    ).toEqual([]);
  });

  test("follows relationships between exact versions", () => {
    const store = workspace.open();
    const imported = unit();
    store.importRecords(imported.records);
    const observation = imported.observations[0];
    const evaluation = imported.evaluations[0];
    if (observation === undefined || evaluation === undefined) throw new Error("fixture is empty");

    // observation -> run
    expect(store.runOf(recordId(observation))?.record.key.runId).toBe("run-1");
    // evaluation -> observation, both directions
    expect(store.relations(recordId(evaluation)).references).toContainEqual({
      relation: "observation",
      id: recordId(observation),
    });
    expect(store.relations(recordId(observation)).referencedBy).toContainEqual({
      relation: "observation",
      id: recordId(evaluation),
    });
    expect(store.listEvaluations({ trial: identityKey(observation) }).map((e) => e.id)).toEqual([
      recordId(evaluation),
    ]);
    expect(store.listEvaluations({ run: RUN, armId: "candidate" })).toEqual([]);
    // assessment membership
    const [assessment] = store.listAssessments({ run: RUN, armId: "baseline" });
    expect(assessment?.record.members.map((m) => m.evaluation).sort()).toEqual(
      imported.evaluations.map(recordId).sort(),
    );
    const members = store
      .relations(recordId(imported.assessment))
      .references.filter((r) => r.relation === "member");
    expect(members).toHaveLength(imported.evaluations.length);
    // observation -> output artifact
    expect(store.relations(recordId(observation)).references).toContainEqual({
      relation: "output",
      id: recordId(imported.artifacts[0] ?? observation),
    });
  });

  test("refuses an evaluation that names an observation of a different trial", () => {
    const store = workspace.open();
    const imported = unit();
    const [first, second] = imported.evaluations;
    if (first === undefined || second === undefined) throw new Error("fixture is empty");
    const crossed = { ...first, observation: second.observation };
    expect(() => store.importRecords([...imported.records, crossed])).toThrow(ImportRejectedError);
    expect(store.counts().run.versions).toBe(0);
  });

  test("refuses evaluations and assessments whose suite disagrees with what they refer to", () => {
    const store = workspace.open();
    const imported = unit();
    const [evaluation] = imported.evaluations;
    if (evaluation === undefined) throw new Error("fixture is empty");
    const reject = (records: AnyRecord[]): ImportRejectedError["issues"] => {
      try {
        store.importRecords(records);
      } catch (error) {
        if (error instanceof ImportRejectedError) return error.issues;
        throw error;
      }
      throw new Error("expected the import to be rejected");
    };
    const withoutOriginal = (original: AnyRecord, replacement: AnyRecord): AnyRecord[] =>
      imported.records.map((r) => (r === original ? replacement : r));

    const strayEvaluation = { ...evaluation, suite: "other" };
    expect(reject(withoutOriginal(evaluation, strayEvaluation)).map((i) => i.code)).toContain(
      "inconsistent_reference",
    );
    const strayAssessment = { ...imported.assessment, suite: "other" };
    expect(reject(withoutOriginal(imported.assessment, strayAssessment)).map((i) => i.code)).toContain(
      "inconsistent_reference",
    );
    expect(store.counts().run.versions).toBe(0);
  });

  test("refuses a legacy assessment in a different suite from its run, though legacy runs ignore suite in their identity", () => {
    const store = workspace.open();
    const [source, run, observation] = legacyUnit();
    if (source?.kind !== "source" || run?.kind !== "run" || observation?.kind !== "observation") {
      throw new Error("fixture changed");
    }
    const template = unit();
    const evaluation: EvaluationRecord = {
      ...(template.evaluations[0] as EvaluationRecord),
      suite: "extraction",
      trial: identityKey(observation),
      observation: recordId(observation),
      source: recordId(source),
    };
    const { armId: _armId, ...assessmentBase } = template.assessment;
    const assessment = (suite: string): AssessmentRecord => ({
      ...assessmentBase,
      suite,
      run: run.key,
      expectedTrials: known(1),
      members: [{ trial: identityKey(observation), evaluation: recordId(evaluation), basis: "original" }],
      source: recordId(source),
    });
    const records = (suite: string): AnyRecord[] => [source, run, observation, evaluation, assessment(suite)];
    expect(() => store.importRecords(records("other"))).toThrow(ImportRejectedError);
    expect(store.counts().run.versions).toBe(0);
    expect(store.importRecords(records("extraction")).stored).toBe(5);
  });
});

describe("reimport and conflicts", () => {
  test("importing the same evidence again changes nothing", () => {
    const store = workspace.open();
    const first = store.importRecords(unit().records);
    expect(first.stored).toBe(unit().records.length);
    const before = store.counts();

    const again = store.importRecords(unit().records);
    expect(again.stored).toBe(0);
    expect(again.conflicts).toBe(0);
    expect(again.unchanged).toBe(unit().records.length);
    expect(again.importId).toBeUndefined();
    expect(store.counts()).toEqual(before);
    expect(store.listObservations({ run: RUN })).toHaveLength(4);
  });

  test("keeps an altered copy beside the original as a conflict, with both versions visible", () => {
    const store = workspace.open();
    const original = unit();
    store.importRecords(original.records);
    const cleanSpend = spend(store.listObservations({ run: RUN }));
    expect(cleanSpend).toBeCloseTo(4 * BILLED_PER_CALL);

    const altered = unit({ locator: "copies/run-1", alter: true });
    const report = store.importRecords(altered.records);
    const conflicted = report.outcomes.filter((o) => o.result === "conflict").map((o) => o.kind);
    // The evaluation and the assessment judge the altered observation, so they differ too.
    expect(conflicted.sort()).toEqual(["assessment", "evaluation", "observation", "source"]);

    const changedObservation = altered.observations.find((o) => o.outcome === "failed");
    const originalObservation = original.observations.find(
      (o) => o.key.scheme === "native" && o.key.armId === "baseline" && o.key.scenarioId === "s1",
    );
    if (changedObservation === undefined || originalObservation === undefined)
      throw new Error("fixture is empty");
    const identity = identityKey(changedObservation);
    expect(identity).toBe(identityKey(originalObservation));

    // Both versions are visible, the first-stored one is the default, and the read says so.
    const entry = store.get(identity);
    expect(entry?.conflict).toBe(true);
    expect(entry?.isDefault).toBe(true);
    expect(entry?.id).toBe(recordId(originalObservation));
    expect(entry?.versions.map((v) => v.id)).toEqual([
      recordId(originalObservation),
      recordId(changedObservation),
    ]);
    const other = store.getVersion(recordId(changedObservation));
    expect(outcomeOf(other)).toBe("failed");
    expect(other?.isDefault).toBe(false);
    expect(other?.conflict).toBe(true);
    expect(outcomeOf(store.get(identity, { version: recordId(changedObservation) }))).toBe("failed");

    // A conflict is not another execution, repetition, or spend.
    expect(store.listRuns()).toHaveLength(1);
    expect(store.listObservations({ run: RUN })).toHaveLength(4);
    expect(spend(store.listObservations({ run: RUN }))).toBeCloseTo(cleanSpend);
    const counts = store.counts();
    expect(counts.observation).toEqual({ identities: 4, versions: 5, conflicts: 1 });
    expect(counts.run).toEqual({ identities: 1, versions: 1, conflicts: 0 });

    // The default list flags it; choosing the other version is explicit.
    const flagged = store.listObservations({ run: RUN, armId: "baseline" });
    expect(flagged.filter((o) => o.conflict)).toHaveLength(1);
    const chosen = store.listObservations(
      { run: RUN, armId: "baseline" },
      { select: { [identity]: recordId(changedObservation) } },
    );
    expect(chosen.find((o) => o.identity === identity)?.record.outcome).toBe("failed");

    // Relationships hang off the exact version they were made against: each observation version is
    // judged by its own evaluation version, and neither borrows the other's.
    const judging = (id: typeof changedObservation extends never ? never : ReturnType<typeof recordId>) =>
      store
        .relations(id)
        .referencedBy.filter((r) => r.relation === "observation")
        .map((r) => r.id);
    const originalJudges = judging(recordId(originalObservation));
    const changedJudges = judging(recordId(changedObservation));
    expect(originalJudges).toHaveLength(1);
    expect(changedJudges).toHaveLength(1);
    expect(originalJudges).not.toEqual(changedJudges);
  });

  test("treats the same run from two physical locations as one execution and records both places", () => {
    const store = workspace.open();
    const canonical = unit({ locator: "canonical/run-1" });
    const copy = unit({ locator: "snapshots/2026-02-01/run-1" });
    store.importRecords(canonical.records);
    const before = store.counts();
    const report = store.importRecords(copy.records);

    expect(report.stored).toBe(0);
    expect(report.conflicts).toBe(0);
    expect(store.counts()).toEqual(before);
    expect(store.listRuns()).toHaveLength(1);

    const source = store.getVersion(recordId(canonical.source));
    expect(source?.locations).toEqual(["canonical/run-1", "snapshots/2026-02-01/run-1"]);
    expect(source?.sightings.map((s) => s.locator)).toEqual([
      "canonical/run-1",
      "snapshots/2026-02-01/run-1",
    ]);
    expect(source?.sightings.every((s) => s.attempt?.adapter.name === "demo-adapter")).toBe(true);
    const artifact = canonical.artifacts[0];
    if (artifact === undefined) throw new Error("fixture is empty");
    expect(store.getVersion(recordId(artifact))?.locations).toEqual([
      artifact.locator,
      artifact.locator.replace("canonical/run-1", "snapshots/2026-02-01/run-1"),
    ]);
    // A record without a locator of its own reports where it was read through its linked source.
    expect(store.getVersion(recordId(canonical.run))?.locations).toEqual([
      "canonical/run-1",
      "snapshots/2026-02-01/run-1",
    ]);
  });

  test("does the same for a legacy run, and a content change in either copy is a conflict", () => {
    const store = workspace.open();
    store.importRecords(legacyUnit({ locator: "canonical/2025-12-01-extraction" }));
    const again = store.importRecords(legacyUnit({ locator: "copy/2025-12-01-extraction" }));
    expect(again.stored + again.conflicts).toBe(0);
    expect(store.counts().run).toEqual({ identities: 1, versions: 1, conflicts: 0 });
    expect(store.counts().observation).toEqual({ identities: 1, versions: 1, conflicts: 0 });

    const changed = store.importRecords(legacyUnit({ locator: "copy/2025-12-01-extraction", alter: true }));
    expect(
      changed.outcomes
        .filter((o) => o.result === "conflict")
        .map((o) => o.kind)
        .sort(),
    ).toEqual(["observation", "source"]);
    expect(store.counts().observation).toEqual({ identities: 1, versions: 2, conflicts: 1 });
    expect(store.listRuns()).toHaveLength(1);
  });
});

describe("atomic imports", () => {
  test("a batch that fails part-way leaves nothing behind, and a corrected retry succeeds", () => {
    const store = workspace.open();
    const imported = unit();
    const [evaluation] = imported.evaluations;
    if (evaluation === undefined) throw new Error("fixture is empty");
    // Every other record writes fine; this evaluation points at an observation that was never stored.
    const orphan = {
      ...evaluation,
      sourceEvaluationId: "orphan",
      observation: recordId({ ...imported.observations[0], outcome: "skipped" } as ObservationRecord),
    };
    const failing = [...imported.records, orphan];

    expect(() => store.importRecords(failing)).toThrow(ImportRejectedError);
    expect(Object.values(store.counts()).every((c) => c.versions === 0)).toBe(true);
    expect(store.listRuns()).toEqual([]);
    expect(store.getVersion(recordId(imported.source))).toBeUndefined();
    expect(store.relations(recordId(imported.run))).toEqual({ references: [], referencedBy: [] });

    const retry = store.importRecords(imported.records);
    expect(retry.stored).toBe(imported.records.length);
    expect(store.listObservations({ run: RUN })).toHaveLength(4);
  });

  test("a batch with an invalid record is refused whole", () => {
    const store = workspace.open();
    const imported = unit();
    const broken = { ...imported.observations[0], outcome: "exploded" };
    let caught: unknown;
    try {
      store.importRecords([...imported.records, broken]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ImportRejectedError);
    expect((caught as ImportRejectedError).issues[0]).toMatchObject({
      code: "invalid_record",
      index: imported.records.length,
    });
    expect(store.counts().source.versions).toBe(0);
  });

  test("refuses records of another project", () => {
    const store = workspace.open();
    const imported = unit();
    const foreign = { ...imported.source, project: "elsewhere" };
    expect(() => store.importRecords([foreign])).toThrow(/project/);
    expect(store.counts().source.versions).toBe(0);
  });
});

describe("run lifecycle", () => {
  test("an evolving run is a status, not evidence, until its completed record is stored", () => {
    const store = workspace.open();
    store.setRunStatus(RUN, { state: "queued" });
    store.setRunStatus(RUN, { state: "running", completed: 1, total: 4 });
    store.setRunStatus(RUN, { state: "running", completed: 3, total: 4 });

    expect(store.listRuns()).toHaveLength(1);
    expect(store.runStatus(RUN)).toMatchObject({ phase: "active", state: "running", completed: 3, total: 4 });
    expect(store.listRuns()[0]?.evidence).toBeUndefined();
    expect(store.counts().run.versions).toBe(0);

    store.importRecords(unit().records);
    expect(store.listRuns()).toHaveLength(1);
    expect(store.runStatus(RUN)).toMatchObject({ phase: "final", completion: "completed" });
    expect(store.counts().run).toEqual({ identities: 1, versions: 1, conflicts: 0 });

    expect(() => store.setRunStatus(RUN, { state: "running" })).toThrow(RunFinalizedError);
  });

  test("rejects a status that makes no sense", () => {
    const store = workspace.open();
    expect(() => store.setRunStatus(RUN, { state: "running", completed: 5, total: 2 })).toThrow(RangeError);
    expect(store.listRuns()).toEqual([]);
  });
});
