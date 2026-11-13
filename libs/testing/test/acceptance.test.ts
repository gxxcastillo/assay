import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { verifyArtifact } from "@assay/artifacts";
import type { ArtifactRecord, AssessmentRecord, ObservationRecord, RunRecord } from "@assay/records";
import { canonicalJson, observationOrigin, recordId, summarizeMembership } from "@assay/records";
import { ImportRejectedError } from "@assay/store";
import type { RunRef, Store, Versioned } from "@assay/store";
import {
  alterSource,
  copySource,
  failedAndSkippedRun,
  importFromAdapter,
  incompleteReviewRun,
  interruptedPaidCallRun,
  legacyRun,
  mockRun,
  multiArmLiveRun,
  referenceAdapter,
  reviewedRun,
  syntheticCases,
  unknownCostRun,
  unsignedDirtyMockRun,
  writeFrameworkRun,
  writeLegacyRun,
} from "../src/index";
import type { BuiltRun, SummaryFile } from "../src/index";
import { useWorkspace } from "../src/workspace";

// The acceptance items for recording and inspecting evidence that can be checked without the CLI, on synthetic sources: a source
// is written to a temp directory, read through the reference adapter, imported into a real SQLite
// store, and read back through the store's public interface.

const workspace = useWorkspace("demo");

const refOf = (built: { runId: string }, suite = "answers"): RunRef => ({
  suite,
  key: { scheme: "native", runId: built.runId },
});

async function importRun(build: (root: string) => BuiltRun, store: Store = workspace.open()) {
  const built = build(workspace.directory());
  const report = await importFromAdapter(store, referenceAdapter, { location: built.location });
  return { built, store, report, ref: refOf(built) };
}

const callsOf = (observations: Versioned<ObservationRecord>[]) => observations.flatMap((o) => o.record.calls);
const billed = (observations: Versioned<ObservationRecord>[]): number =>
  Math.round(
    callsOf(observations).reduce((sum, c) => sum + (c.cost.basis === "billed" ? c.cost.usd : 0), 0) * 10_000,
  ) / 10_000;

function observationsOf(store: Store, ref: RunRef, armId?: string): Versioned<ObservationRecord>[] {
  return store.listObservations({ run: ref, ...(armId === undefined ? {} : { armId }) });
}

const nativeKey = (o: Versioned<ObservationRecord>) => {
  if (o.record.key.scheme !== "native") throw new Error("expected a native observation");
  return o.record.key;
};

function runRecord(store: Store, ref: RunRef): RunRecord {
  const run = store.getRun(ref)?.evidence?.record;
  if (run === undefined) throw new Error("run was not stored");
  return run;
}

function assessmentsOf(store: Store, ref: RunRef, armId: string): Map<string, Versioned<AssessmentRecord>> {
  return new Map(store.listAssessments({ run: ref, armId }).map((a) => [a.record.label, a]));
}

const metric = (assessment: AssessmentRecord, name: string): unknown => {
  const found = assessment.metrics.find((m) => m.name === name)?.value;
  return found?.state === "computed" ? found.value : found;
};

describe("a multi-arm live run", () => {
  test("keeps each arm separately selectable with its identities preserved", async () => {
    const { built, store, ref } = await importRun(multiArmLiveRun);

    expect(store.listRuns()).toHaveLength(1);
    expect(runRecord(store, ref).arms.map((a) => a.armId)).toEqual(["A0-base", "A1-terse", "A2-verbose"]);
    expect(observationsOf(store, ref)).toHaveLength(30);
    for (const armId of built.arms) {
      const selected = observationsOf(store, ref, armId);
      expect(selected.map((o) => o.record.key)).toEqual(
        built.trials.filter((t) => t.key.armId === armId).map((t) => t.observation),
      );
    }
    // Arm, scenario, and repetition identities survive.
    expect(nativeKey(observationsOf(store, ref, "A1-terse")[3] as Versioned<ObservationRecord>)).toEqual({
      scheme: "native",
      runId: built.runId,
      armId: "A1-terse",
      scenarioId: "sc-02",
      repetition: 1,
    });
  });

  test("shows configuration, source state, dataset, origin, outputs, and no warnings", async () => {
    const { store, ref } = await importRun(multiArmLiveRun);
    const run = runRecord(store, ref);
    expect(run.configuration).toEqual({ state: "known", value: { mode: "live", repetitions: 2, capUsd: 2 } });
    expect(run.sourceState).toEqual({
      commit: { state: "known", value: "a1b2c3d" },
      dirty: { state: "known", value: false },
      changedPaths: { state: "known", value: [] },
    });
    expect(run.dataset).toEqual({ state: "known", value: { id: "synthetic-set-v1" } });
    expect(run.warnings).toEqual([]);
    expect(run.completion).toEqual({ state: "known", value: "completed" });
    for (const arm of run.arms) expect(arm.configuration.state).toBe("known");

    const observations = observationsOf(store, ref);
    expect(observations.every((o) => observationOrigin(o.record) === "live")).toBe(true);
    expect(observations.every((o) => o.record.outputs.length === 1)).toBe(true);
    expect(observations.every((o) => o.record.scenarioDigest.state === "known")).toBe(true);
  });

  test("imports each arm's original assessment with exact member identities", async () => {
    const { built, store, ref } = await importRun(multiArmLiveRun);
    for (const armId of built.arms) {
      const assessment = assessmentsOf(store, ref, armId).get("original")?.record;
      if (assessment === undefined) throw new Error(`no original assessment for ${armId}`);
      const identities = observationsOf(store, ref, armId).map((o) => o.identity);
      expect(assessment.members.map((m) => m.trial)).toEqual([...identities].sort());
      expect(assessment.members.every((m) => m.basis === "original")).toBe(true);
      expect(assessment.evaluator.scorerCommit).toEqual({ state: "known", value: "a1b2c3d" });
      expect(summarizeMembership(assessment)).toMatchObject({ total: 10, original: 10, unassessed: 0 });
      expect(metric(assessment, "pending_review")).toBe(10);
    }
  });
});

describe("absent provenance, origin, and warnings", () => {
  test("a legacy run shows every absent field as missing with a reason, never blank", async () => {
    const root = workspace.directory();
    const built = legacyRun(root);
    const store = workspace.open();
    await importFromAdapter(store, referenceAdapter, { location: built.location });

    const [summary] = store.listRuns();
    const run = summary?.evidence?.record;
    if (run === undefined) throw new Error("legacy run was not stored");
    expect(run.key).toEqual({ scheme: "legacy", runId: built.runId });
    const fields = [
      run.startedAt,
      run.completion,
      run.configuration,
      run.dataset,
      run.scenarioDigestCovers,
      run.sourceState.commit,
      run.sourceState.dirty,
      run.sourceState.changedPaths,
    ];
    for (const field of fields) {
      expect(field.state).toBe("missing");
      expect(field.state === "missing" && field.reason.length > 0).toBe(true);
    }
    const observations = observationsOf(store, { suite: run.suite, key: run.key });
    expect(observations.map((o) => o.record.key)).toEqual([...built.observations]);
    expect(observations.every((o) => o.record.scenarioDigest.state === "missing")).toBe(true);
    expect(observations.map((o) => o.record.outcome)).toEqual(["completed", "failed", "completed"]);
  });

  test("a native run's identity is namespaced apart from a legacy run with the same name", async () => {
    const store = workspace.open();
    const native = writeFrameworkRun(workspace.directory(), {
      runId: "shared-name",
      arms: ["A0-base"],
      scenarios: 1,
      repetitions: 1,
    });
    const legacy = writeLegacyRun(workspace.directory(), { runId: "shared-name" });
    await importFromAdapter(store, referenceAdapter, { location: native.location });
    await importFromAdapter(store, referenceAdapter, { location: legacy.location });
    expect(store.listRuns()).toHaveLength(2);
    expect(store.counts().run).toEqual({ identities: 2, versions: 2, conflicts: 0 });
    expect(store.counts().source).toEqual({ identities: 2, versions: 2, conflicts: 0 });
  });

  test("a mock run shows origin mock, no cap, and cost not billed", async () => {
    const { store, ref, built } = await importRun(mockRun);
    const run = runRecord(store, ref);
    expect(run.configuration).toEqual({ state: "known", value: { mode: "mock", repetitions: 1 } });
    const observations = observationsOf(store, ref);
    expect(observations).toHaveLength(15);
    expect(observations.every((o) => observationOrigin(o.record) === "mock")).toBe(true);
    expect(callsOf(observations).every((c) => c.cost.basis === "not_billed")).toBe(true);
    expect(billed(observations)).toBe(0);
    expect(built.summary.arms["A0-base"]?.costUsd).toBe(0);
  });

  test("a dirty tree and an unsigned bank travel with the run as warnings", async () => {
    const dirty = await importRun(mockRun);
    expect(runRecord(dirty.store, dirty.ref).warnings.map((w) => w.code)).toEqual(["dirty_tree"]);
    expect(runRecord(dirty.store, dirty.ref).warnings[0]?.details).toEqual({
      changedPaths: ["src/prompts/answer.ts", "src/score/gates.ts", "notes/draft.md"],
    });

    const both = await importRun(unsignedDirtyMockRun);
    const run = runRecord(both.store, both.ref);
    expect(run.warnings.map((w) => w.code)).toEqual(["unsigned_bank", "dirty_tree"]);
    expect(run.sourceState.dirty).toEqual({ state: "known", value: true });
    expect(run.sourceState.changedPaths).toEqual({
      state: "known",
      value: ["src/prompts/answer.ts", "src/bank/questions.json"],
    });
  });
});

describe("folding the source's logs", () => {
  const summaryOf = (location: string): SummaryFile =>
    JSON.parse(readFileSync(join(location, "summary.json"), "utf8")) as SummaryFile;

  for (const [name, build] of Object.entries(syntheticCases)) {
    test(`call counts and cost match the source's own summary: ${name}`, async () => {
      const { built, store, ref } = await importRun(build);
      const summary = summaryOf(built.location);
      expect(summary).toEqual(built.summary);
      expect(Object.keys(summary.arms)).toEqual([...built.arms]);
      for (const [armId, expected] of Object.entries(summary.arms)) {
        const observations = observationsOf(store, ref, armId);
        const calls = callsOf(observations);
        const count = (outcome: string) => observations.filter((o) => o.record.outcome === outcome).length;
        expect({
          trials: observations.length,
          completed: count("completed"),
          failed: count("failed"),
          skipped: count("skipped"),
          interrupted: count("interrupted"),
          calls: {
            total: calls.length,
            live: calls.filter((c) => c.origin === "live").length,
            mock: calls.filter((c) => c.origin === "mock").length,
          },
          unknownOutcomeCalls: calls.filter((c) => c.status === "unknown").length,
          unknownCostCalls: calls.filter((c) => c.cost.basis === "unknown").length,
          costUsd: billed(observations),
        }).toEqual(expected);
      }
    });
  }

  test("the trial lifecycle log folds by trial id with the last line winning, and no generated id is kept", async () => {
    const { built, store, ref } = await importRun(failedAndSkippedRun);
    const log = readFileSync(join(built.location, "trials.jsonl"), "utf8").trim().split("\n");
    expect(log.length).toBeGreaterThan(built.trials.length); // several lines per trial
    const observations = observationsOf(store, ref);
    expect(observations).toHaveLength(built.trials.length);
    for (const trial of built.trials) {
      const stored = observations.find(
        (o) => canonicalJson(o.record.key) === canonicalJson(trial.observation),
      );
      expect(stored?.record.outcome).toBe(trial.state);
    }
    const everything = JSON.stringify(observationsOf(store, ref).map((o) => o.record));
    for (const trial of built.trials) expect(everything).not.toContain(trial.trialId);
  });

  test("a different set of generated ids gives the same observations", async () => {
    const options = {
      runId: "alpha-ids",
      arms: ["A0-base", "A1-terse"],
      scenarios: 3,
      repetitions: 2,
    } as const;
    const one = writeFrameworkRun(workspace.directory(), options);
    const two = writeFrameworkRun(workspace.directory(), { ...options, idSeed: "another seed" });
    expect(one.trials[0]?.trialId).not.toBe(two.trials[0]?.trialId);
    const ids = async (location: string) =>
      (
        await referenceAdapter.import({ project: "demo", location, importedAt: "2030-06-01T00:00:00Z" })
      ).records
        .filter((r) => r.kind === "observation")
        .map(recordId)
        .sort();
    expect(await ids(one.location)).toEqual(await ids(two.location));
  });
});

describe("failed, skipped, interrupted, and unknown work", () => {
  test("failed and skipped trials stay visible, and a missing pass rate is uncomputable, not zero", async () => {
    const { built, store, ref } = await importRun(failedAndSkippedRun);
    const outcomes = observationsOf(store, ref).map((o) => o.record.outcome);
    expect(outcomes.filter((o) => o === "failed")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "skipped")).toHaveLength(1);

    const failed = observationsOf(store, ref, "A0-base").find((o) => o.record.outcome === "failed");
    expect(failed?.record.error).toBe("model refused the request");
    expect(failed?.record.calls[0]).toMatchObject({
      status: "failed",
      cost: { basis: "billed", usd: 0.004 },
    });
    const skipped = observationsOf(store, ref, "A1-terse").find((o) => o.record.outcome === "skipped");
    expect(skipped?.record.calls).toEqual([]);

    // The failed trial was evaluated with no gates: its rate cannot be computed.
    const [evaluation] = store.listEvaluations({ trial: failed?.identity ?? "" });
    expect(evaluation?.record.metrics.find((m) => m.name === "pass_rate")?.value.state).toBe("uncomputable");
    expect(evaluation?.record.metrics.find((m) => m.name === "gates_total")?.value).toEqual({
      state: "computed",
      value: 0,
    });

    // The skipped trial was never evaluated, so its arm's population is short by one, and says so.
    const skippedArm = assessmentsOf(store, ref, "A1-terse").get("original")?.record;
    expect(summarizeMembership(skippedArm as AssessmentRecord)).toMatchObject({ total: 2, unassessed: 1 });
    expect(built.summary.arms["A1-terse"]?.skipped).toBe(1);
  });

  test("an interrupted run keeps a paid call with no outcome as unknown, with unknown cost", async () => {
    const { store, ref } = await importRun(interruptedPaidCallRun);
    expect(runRecord(store, ref).completion).toEqual({ state: "known", value: "interrupted" });
    const observations = observationsOf(store, ref);
    const lost = observations.find(
      (o) => o.record.key.scheme === "native" && o.record.key.scenarioId === "sc-03",
    );
    expect(lost?.record.outcome).toBe("interrupted");
    expect(lost?.record.calls).toEqual([
      {
        sequence: 0,
        origin: "live",
        status: "unknown",
        cost: { basis: "unknown", reason: expect.any(String) },
      },
    ]);
    const idle = observations.find(
      (o) => o.record.key.scheme === "native" && o.record.key.scenarioId === "sc-04",
    );
    expect(idle?.record).toMatchObject({ outcome: "interrupted", calls: [] });
    // Two completed calls are billed; the lost one is not counted as zero spend, it is unknown.
    expect(billed(observations)).toBe(0.025);
    expect(callsOf(observations).filter((c) => c.cost.basis === "unknown")).toHaveLength(1);
  });

  test("a call whose outcome reports no cost has unknown cost, not zero", async () => {
    const { store, ref } = await importRun(unknownCostRun);
    const calls = callsOf(observationsOf(store, ref));
    expect(calls.filter((c) => c.status === "succeeded")).toHaveLength(3);
    expect(calls.filter((c) => c.cost.basis === "unknown")).toHaveLength(1);
    expect(billed(observationsOf(store, ref))).toBe(0.025);
  });
});

describe("reviewed populations", () => {
  test("a reviewed population carries unamended trials forward and counts nothing twice", async () => {
    const { store, ref } = await importRun(reviewedRun);
    const original = assessmentsOf(store, ref, "A0-base").get("original");
    const reviewed = assessmentsOf(store, ref, "A0-base").get("reviewed-1");
    if (original === undefined || reviewed === undefined) throw new Error("populations were not imported");

    expect(summarizeMembership(original.record)).toMatchObject({ total: 10, original: 10 });
    expect(summarizeMembership(reviewed.record)).toEqual({
      total: 10,
      original: 0,
      amended: 8,
      carriedForward: 2,
      unassessed: 0,
    });
    expect(reviewed.record.supersedes).toBe(original.id);
    expect(original.record.supersedes).toBeUndefined();

    // One member per trial in each population, and the same trials in both.
    const trials = reviewed.record.members.map((m) => m.trial);
    expect(new Set(trials).size).toBe(10);
    expect(trials).toEqual(original.record.members.map((m) => m.trial));

    // Carried-forward members are the original evaluation versions; amended members supersede them.
    const originalOf = new Map(original.record.members.map((m) => [m.trial, m.evaluation]));
    for (const member of reviewed.record.members) {
      const replaced = originalOf.get(member.trial);
      if (replaced === undefined) throw new Error("a reviewed member has no original");
      if (member.basis === "carried_forward") {
        expect(member.evaluation).toBe(replaced);
      } else {
        const amendment = store.getVersion(member.evaluation)?.record;
        expect(amendment?.kind === "evaluation" && amendment.supersedes).toBe(replaced);
        expect(amendment?.kind === "evaluation" && amendment.evaluator.kind).toBe("human");
        expect(store.relations(member.evaluation).references).toContainEqual({
          relation: "supersedes",
          id: replaced,
        });
      }
    }

    // Per-trial evaluations: the originals all stay, and the amendments are in addition to them.
    expect(store.listEvaluations({ run: ref, armId: "A0-base" })).toHaveLength(10 + 8);
    // Review resolved pending work for the amended trials only.
    expect(metric(original.record, "pending_review")).toBe(10);
    expect(metric(reviewed.record, "pending_review")).toBe(2);
  });

  test("an arm whose trials were all reviewed has nothing carried forward", async () => {
    const { store, ref } = await importRun(reviewedRun);
    const reviewed = assessmentsOf(store, ref, "A3-compact").get("reviewed-1")?.record;
    expect(summarizeMembership(reviewed as AssessmentRecord)).toMatchObject({
      amended: 10,
      carriedForward: 0,
    });
    expect(metric(reviewed as AssessmentRecord, "pending_review")).toBe(0);
  });

  test("an incomplete review stays visible as pending work", async () => {
    const { store, ref } = await importRun(incompleteReviewRun);
    const reviewed = assessmentsOf(store, ref, "A0-base").get("reviewed-1")?.record as AssessmentRecord;
    expect(summarizeMembership(reviewed)).toMatchObject({ total: 8, amended: 2, carriedForward: 6 });
    expect(metric(reviewed, "pending_review")).toBe(6);
  });

  test("a later run shares an arm and scores at another commit; changed scenarios are visible by digest", async () => {
    const store = workspace.open();
    const first = await importRun(multiArmLiveRun, store);
    const second = await importRun(reviewedRun, store);
    expect(store.listRuns()).toHaveLength(2);

    const commit = (armId: string, ref: RunRef) =>
      assessmentsOf(store, ref, armId).get("original")?.record.evaluator.scorerCommit;
    expect(commit("A0-base", first.ref)).toEqual({ state: "known", value: "a1b2c3d" });
    expect(commit("A0-base", second.ref)).toEqual({ state: "known", value: "e4f5a6b" });

    const digestOf = (ref: RunRef, scenarioId: string) =>
      observationsOf(store, ref, "A0-base").find(
        (o) => nativeKey(o).scenarioId === scenarioId && nativeKey(o).repetition === 0,
      )?.record.scenarioDigest;
    expect(digestOf(first.ref, "sc-01")).toEqual(digestOf(second.ref, "sc-01"));
    expect(digestOf(first.ref, "sc-02")).not.toEqual(digestOf(second.ref, "sc-02"));
    expect(runRecord(store, first.ref).scenarioDigestCovers).toEqual({ state: "known", value: ["input"] });
  });
});

describe("importing again, from elsewhere, and altered", () => {
  test("importing a run twice creates no second execution, repetition, or cost", async () => {
    const { built, store, ref, report } = await importRun(multiArmLiveRun);
    expect(report.conflicts).toBe(0);
    const before = store.counts();
    const spend = billed(observationsOf(store, ref));

    const again = await importFromAdapter(store, referenceAdapter, { location: built.location });
    expect(again).toMatchObject({ stored: 0, conflicts: 0, importId: undefined });
    expect(store.counts()).toEqual(before);
    expect(store.listRuns()).toHaveLength(1);
    expect(observationsOf(store, ref)).toHaveLength(30);
    expect(billed(observationsOf(store, ref))).toBe(spend);
    expect(spend).toBe(Object.values(built.summary.arms).reduce((sum, arm) => sum + arm.costUsd, 0));
  });

  test("a deliberately altered copy is a conflict and both versions remain", async () => {
    const { built, store, ref } = await importRun(multiArmLiveRun);
    const before = store.counts();
    const spend = billed(observationsOf(store, ref));
    const altered = copySource(built.location, workspace.directory());
    alterSource(altered);

    const report = await importFromAdapter(store, referenceAdapter, { location: altered });
    expect(report.conflicts).toBeGreaterThan(0);
    const conflicted = report.outcomes.filter((o) => o.result === "conflict");
    expect(conflicted.map((o) => o.kind)).toContain("observation");
    expect(conflicted.map((o) => o.kind)).toContain("source");

    // The altered trial is one observation with two versions; the original stays the default.
    const alteredTrial = conflicted.find((o) => o.kind === "observation");
    if (alteredTrial === undefined) throw new Error("no observation conflict");
    const entry = store.get(alteredTrial.identity);
    expect(entry?.conflict).toBe(true);
    expect(entry?.versions).toHaveLength(2);
    expect(entry?.record.kind === "observation" && entry.record.outcome).toBe("completed");
    const other = store.getVersion(alteredTrial.id);
    expect(other?.record.kind === "observation" && other.record.outcome).toBe("failed");

    // It is no further execution, repetition, or spend.
    expect(store.listRuns()).toHaveLength(1);
    expect(store.counts().run).toEqual(before.run);
    expect(store.counts().observation.identities).toBe(before.observation.identities);
    expect(observationsOf(store, ref)).toHaveLength(30);
    expect(billed(observationsOf(store, ref))).toBe(spend);
  });

  test("the same run from two physical locations is one execution, framework and legacy alike", async () => {
    const store = workspace.open();
    const framework = multiArmLiveRun(workspace.directory());
    const legacy = legacyRun(workspace.directory());
    const sources = [framework.location, legacy.location];
    for (const location of sources) await importFromAdapter(store, referenceAdapter, { location });
    const before = store.counts();

    const copies: string[] = sources.map((location) => copySource(location, workspace.directory()));
    for (const copy of copies) {
      const report = await importFromAdapter(store, referenceAdapter, { location: copy });
      expect(report).toMatchObject({ stored: 0, conflicts: 0 });
    }
    expect(store.counts()).toEqual(before);
    expect(store.listRuns()).toHaveLength(2);
    for (const [index, location] of sources.entries()) {
      const copy = copies[index];
      const source = store.listSources().find((s) => s.record.locator === location);
      if (source === undefined) throw new Error("source was not stored");
      expect(source.versions).toHaveLength(1);
      expect(store.getVersion(source.id)?.locations).toEqual([location, copy ?? ""]);
    }
  });

  test("a content change in a copy of a legacy run is a conflict", async () => {
    const store = workspace.open();
    const legacy = legacyRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: legacy.location });
    const altered = copySource(legacy.location, workspace.directory());
    alterSource(altered);
    const report = await importFromAdapter(store, referenceAdapter, { location: altered });
    expect(
      report.outcomes
        .filter((o) => o.result === "conflict")
        .map((o) => o.kind)
        .sort(),
    ).toEqual(["observation", "source"]);
    expect(store.counts().observation).toEqual({ identities: 3, versions: 4, conflicts: 1 });
    expect(store.listRuns()).toHaveLength(1);
  });
});

describe("an import that fails part-way", () => {
  test("leaves no partial relationships, and a retry succeeds", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    const { records } = await referenceAdapter.import({
      project: "demo",
      location: built.location,
      importedAt: "2030-06-01T00:00:00Z",
    });
    const run = records.find((r): r is RunRecord => r.kind === "run");
    if (run === undefined) throw new Error("no run record");

    // One observation in the middle of the batch is damaged.
    const middle = records.findIndex((r, i) => r.kind === "observation" && i > records.length / 2);
    const damaged: unknown[] = records.map((r, i) => (i === middle ? { ...r, outcome: "exploded" } : r));
    expect(() => store.importRecords(damaged)).toThrow(ImportRejectedError);
    expect(Object.values(store.counts()).every((c) => c.versions === 0)).toBe(true);
    expect(store.listRuns()).toEqual([]);
    expect(store.relations(recordId(run))).toEqual({ references: [], referencedBy: [] });

    // A record that points at an observation that is not in the batch is refused as well.
    const orphaned = records.filter(
      (r, i) => i !== middle && !(r.kind === "observation" && records[middle] === r),
    );
    expect(() => store.importRecords(orphaned)).toThrow(ImportRejectedError);
    expect(store.counts().source.versions).toBe(0);

    const retry = await importFromAdapter(store, referenceAdapter, { location: built.location });
    expect(retry.stored).toBe(records.length);
    expect(observationsOf(store, refOf(built))).toHaveLength(30);
  });
});

describe("external references", () => {
  test("outputs are verified against their recorded content: referenced, changed, then missing", async () => {
    const { built, store, ref } = await importRun(multiArmLiveRun);
    const observation = observationsOf(store, ref)[0]?.record;
    const output = observation?.outputs[0];
    if (output === undefined) throw new Error("no output");
    const artifact = store.getVersion(output.artifact)?.record as ArtifactRecord;
    const root = built.location;

    expect(artifact.locator).toBe("outputs/A0-base/sc-01.0.txt"); // relative to the source, not absolute
    expect((await verifyArtifact(artifact, { root })).availability).toBe("referenced");

    writeFileSync(join(root, artifact.locator), "someone edited this output\n");
    const changed = await verifyArtifact(artifact, { root });
    expect(changed.availability).toBe("changed");

    rmSync(join(root, artifact.locator));
    expect((await verifyArtifact(artifact, { root })).availability).toBe("missing");
  });

  const canRestrict = process.platform !== "win32" && process.getuid?.() !== 0;
  (canRestrict ? test : test.skip)("an output that cannot be read is unverifiable, not missing", async () => {
    const { built, store, ref } = await importRun(multiArmLiveRun);
    const output = observationsOf(store, ref)[0]?.record.outputs[0];
    if (output === undefined) throw new Error("no output");
    const artifact = store.getVersion(output.artifact)?.record as ArtifactRecord;
    chmodSync(join(built.location, artifact.locator), 0o000);
    try {
      expect((await verifyArtifact(artifact, { root: built.location })).availability).toBe("unverifiable");
    } finally {
      chmodSync(join(built.location, artifact.locator), 0o600);
    }
  });
});

describe("sources the reference adapter cannot read", () => {
  const importAt = (location: string) =>
    referenceAdapter.import({ project: "demo", location, importedAt: "2030-06-01T00:00:00Z" });

  test("refuses a directory that is not a run, and a header with no version", async () => {
    const empty = workspace.directory();
    await expect(importAt(empty)).rejects.toThrow(/not a run directory/);

    const built = writeFrameworkRun(workspace.directory(), {
      runId: "unversioned",
      scenarios: 1,
      repetitions: 1,
    });
    const header = JSON.parse(readFileSync(join(built.location, "run.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const { formatVersion: _omitted, ...withoutVersion } = header;
    writeFileSync(join(built.location, "run.json"), JSON.stringify(withoutVersion));
    await expect(importAt(built.location)).rejects.toThrow(/does not read source version \(none stated\)/);
  });

  test("names the file and line of a malformed log", async () => {
    const built = writeFrameworkRun(workspace.directory(), {
      runId: "torn-log",
      scenarios: 1,
      repetitions: 1,
    });
    const path = join(built.location, "calls.jsonl");
    writeFileSync(path, `${readFileSync(path, "utf8")}{"type": "intent", \n`);
    await expect(importAt(built.location)).rejects.toThrow(/calls\.jsonl line \d+ is not valid JSON/);
  });
});
