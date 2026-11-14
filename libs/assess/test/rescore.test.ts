import { describe, expect, test } from "bun:test";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compare } from "@assay/compare";
import type { ComparisonPolicy } from "@assay/compare";
import { recordId } from "@assay/records";
import type { AssessmentRecord, EvaluationRecord, SourceRecord } from "@assay/records";
import { REFERENCE_SCORER_COMMIT, referenceAdapter, syntheticJudgeAdapter } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import {
  ArtifactsNotVerifiedError,
  AssessNotOfferedError,
  AssessmentIdentityTakenError,
  AssessmentNotStoredError,
  BasisNotFoundError,
  EvidenceNotUsableError,
  InvalidAssessOutputError,
  InvalidAssessmentRequestError,
  rescore,
} from "../src/index";
import { counting, fingerprintTree, importRun, rescoreRequest } from "./support";

// Rescoring saved outputs through the reference adapter's deterministic local scorer, against a real
// SQLite store and real files. The original assessment is the run's own, as imported.

const workspace = useWorkspace("demo");

async function setup(options: Parameters<typeof importRun>[2] = {}) {
  const store = workspace.open();
  const root = workspace.directory();
  const imported = await importRun(store, root, options);
  return { store, root, ...imported };
}

const assessmentOf = (store: ReturnType<typeof workspace.open>, id: string) =>
  store.getVersion(id as never)?.record as AssessmentRecord;

describe("a successful rescore", () => {
  test("records a new assessment with its own scorer identity and leaves the original as it was", async () => {
    const { store, built, original } = await setup();
    const before = {
      assessments: store.listAssessments().map((a) => a.id),
      evaluations: store.listEvaluations().map((e) => e.id),
      counts: store.counts(),
    };
    const originalRecord = assessmentOf(store, original);

    const outcome = await rescore(store, referenceAdapter, rescoreRequest(original));

    expect(outcome.basis).toBe(original);
    expect(outcome.assessment).not.toBe(original);
    expect(outcome.evaluations).toBe(6);
    expect(outcome.report.conflicts).toBe(0);
    // The original assessment and every original evaluation are still there, byte for byte.
    expect(before.assessments.every((id) => store.getVersion(id) !== undefined)).toBe(true);
    expect(before.evaluations.every((id) => store.getVersion(id) !== undefined)).toBe(true);
    expect(assessmentOf(store, original)).toEqual(originalRecord);
    const after = store.counts();
    expect(after.assessment.identities).toBe(before.counts.assessment.identities + 1);
    expect(after.evaluation.identities).toBe(before.counts.evaluation.identities + 6);
    expect(after.assessment.conflicts).toBe(0);
    expect(after.evaluation.conflicts).toBe(0);

    const rescored = assessmentOf(store, outcome.assessment);
    // Its own scorer: not the run's commit, and its dirty state is recorded.
    expect(originalRecord.evaluator.scorerCommit).toEqual({ state: "known", value: "aaa1111" });
    expect(rescored.evaluator).toMatchObject({ id: "gates", revision: "4", kind: "deterministic" });
    expect(rescored.evaluator.scorerCommit).toEqual({ state: "known", value: REFERENCE_SCORER_COMMIT });
    expect(rescored.settings).toMatchObject({
      checks: "corrected",
      scorer: { commit: REFERENCE_SCORER_COMMIT, dirty: false },
    });
    // Its own expectations and settings, and it is a population of the same run and arm.
    expect(rescored.expectationVersion).toEqual(originalRecord.expectationVersion);
    expect(rescored.run).toEqual(originalRecord.run);
    expect(rescored.armId).toBe("A0-base");
    expect(rescored.label).toBe("corrected");
    expect(rescored.members.every((m) => m.basis === "original")).toBe(true);
    expect(built.trials.filter((t) => t.state === "completed")).toHaveLength(6);

    // The evaluations judge exactly the saved observation versions.
    const evaluationOf = (id: string) => store.getVersion(id as never)?.record as EvaluationRecord;
    const originalEvaluations = new Map(
      originalRecord.members.map((m) => [m.trial, evaluationOf(m.evaluation)]),
    );
    for (const member of rescored.members) {
      const evaluation = evaluationOf(member.evaluation);
      const earlier = originalEvaluations.get(member.trial);
      expect(evaluation.observation).toBe(earlier?.observation as never);
      expect(evaluation.expectations).toEqual(earlier?.expectations as never);
    }
  });

  test("leaves an attempt record that names the operation, adapter, gate decision, and verified artifacts", async () => {
    const { store, original } = await setup();
    const outcome = await rescore(store, referenceAdapter, rescoreRequest(original));
    const source = store.getVersion(outcome.attempt)?.record as SourceRecord;

    expect(source.system).toBe("refbench");
    expect(source.attempt.importedAt).toBe("2031-01-01T00:00:00Z");
    expect(source.attempt.adapter).toEqual({ name: "reference", version: "1.0.0" });
    expect(source.attempt.operation).toMatchObject({
      name: "assess",
      basis: original,
      decision: "allowed",
      destination: { kind: "local" },
      spend: { state: "not_required" },
    });
    expect(source.attempt.operation?.usage).toBeUndefined();
    // The artifacts verified are the ones the scorer could read: one output per completed trial.
    expect(source.attempt.operation?.artifacts).toHaveLength(6);
    for (const id of source.attempt.operation?.artifacts ?? []) {
      expect(store.getVersion(id)?.record.kind).toBe("artifact");
    }
    // Everything the rescore wrote links to it.
    const rescored = assessmentOf(store, outcome.assessment);
    expect(rescored.source).toBe(outcome.attempt);
  });

  test("a rescore of the same evidence again stores nothing", async () => {
    const { store, original } = await setup();
    const first = await rescore(store, referenceAdapter, rescoreRequest(original));
    const counts = JSON.stringify(store.counts());
    const again = await rescore(
      store,
      referenceAdapter,
      rescoreRequest(original, { assessedAt: "2031-02-02T00:00:00Z" }),
    );

    expect(again.assessment).toBe(first.assessment);
    expect(again.report.stored).toBe(0);
    expect(again.report.conflicts).toBe(0);
    expect(again.report.importId).toBeUndefined();
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("a trial that did not complete is listed as unassessed with the reason, and the rest are scored", async () => {
    const { store, original, built } = await setup({
      plan: (key) =>
        key.scenarioId === "sc-02" && key.repetition === 0
          ? {
              state: "failed",
              error: "model refused",
              calls: [],
              evaluation: { passed: 0, total: 0, pendingReview: false },
              output: false,
            }
          : {},
    });
    const outcome = await rescore(store, referenceAdapter, rescoreRequest(original));
    const rescored = assessmentOf(store, outcome.assessment);
    const failed = built.trials.find((t) => t.state === "failed");
    expect(rescored.members).toHaveLength(5);
    expect(rescored.settings).toMatchObject({
      unassessed: [
        { trial: expect.stringContaining("sc-02"), reason: expect.stringContaining("did not complete") },
      ],
    });
    expect(failed).toBeDefined();
    expect(outcome.evaluations).toBe(5);
  });

  test("writes nothing to the project's files", async () => {
    const { store, built, original } = await setup();
    const before = fingerprintTree(built.location);
    await rescore(store, referenceAdapter, rescoreRequest(original));
    expect(fingerprintTree(built.location)).toEqual(before);
  });

  test("the original and the rescored assessment are comparable: the scorer difference is shown, and a policy that accepts it gets labels", async () => {
    const { store, original } = await setup();
    const outcome = await rescore(store, referenceAdapter, rescoreRequest(original));

    const plain = compare(store, original, outcome.assessment);
    expect(plain.comparability.flags.map((f) => f.code)).toContain("scorer_differs");
    expect(plain.labels.state).toBe("no_policy");
    expect(plain.baseline.scorerAttribution).toEqual({ state: "known", value: "aaa1111" });
    expect(plain.candidate.scorerAttribution).toEqual({ state: "known", value: REFERENCE_SCORER_COMMIT });
    expect(plain.alignment).toMatchObject({ state: "available", matched: 3 });

    const policy: ComparisonPolicy = {
      id: "accepts-the-correction",
      version: "1",
      acceptScorerDifference: () => ({ accepted: true, reason: "the candidate is the corrected scorer" }),
      criterion: ({ baseline, candidate }) => ({
        label:
          candidate.passed > baseline.passed
            ? "improved"
            : candidate.passed < baseline.passed
              ? "regressed"
              : "unchanged",
      }),
    };
    const labelled = compare(store, original, outcome.assessment, { policy });
    expect(labelled.labels.state).toBe("available");
    expect(labelled.labels.scorerDifference).toMatchObject({ accepted: true });
    const labels = labelled.cases.flatMap((c) => c.criteria.map((x) => x.label));
    expect(labels).toContain("improved");
    expect(labels).not.toContain("regressed");
    // Every changed case links back to the evidence of both sides.
    const changed = labelled.cases.filter((c) => c.changed);
    expect(changed.length).toBeGreaterThan(0);
    expect(
      changed.every((c) => (c.baseline?.evidence.length ?? 0) > 0 && (c.candidate?.evidence.length ?? 0) > 0),
    ).toBe(true);
  });

  test("an unknown scorer, or one the adapter does not offer, is refused by the adapter and stores nothing", async () => {
    const { store, original } = await setup();
    const counts = JSON.stringify(store.counts());
    await expect(
      rescore(
        store,
        referenceAdapter,
        rescoreRequest(original, { evaluator: { id: "gates", revision: "9" } }),
      ),
    ).rejects.toThrow(/offers evaluator gates@4/);
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("the caller's settings change the expectations the rescore records", async () => {
    const { store, original } = await setup();
    const outcome = await rescore(
      store,
      referenceAdapter,
      rescoreRequest(original, { label: "new-expectations", settings: { expectationRevision: "v2" } }),
    );
    const rescored = assessmentOf(store, outcome.assessment);
    expect(rescored.expectationVersion).toEqual({ state: "known", value: "expectations-v2" });
    expect(rescored.settings).toMatchObject({ expectationRevision: "v2" });
    const report = compare(store, original, outcome.assessment);
    expect(report.comparability.flags.map((f) => f.code)).toContain("expectation_version_differs");
  });
});

describe("a rescore is refused when the saved outputs are not as recorded", () => {
  test("a missing output is named, and nothing is scored or stored", async () => {
    const { store, built, original } = await setup();
    rmSync(join(built.location, "outputs/A0-base/sc-02.1.txt"));
    const counted = counting(referenceAdapter);
    const counts = JSON.stringify(store.counts());

    const error = await rescore(store, counted.adapter, rescoreRequest(original)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ArtifactsNotVerifiedError);
    const refused = error as ArtifactsNotVerifiedError;
    expect(refused.problems).toHaveLength(1);
    expect(refused.problems[0]).toMatchObject({
      artifact: "run-1/A0-base/sc-02.1.txt",
      availability: "missing",
    });
    expect(refused.message).toContain("sc-02.1.txt is missing");
    expect(counted.calls()).toBe(0);
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("a changed output is named with the reason, and every problem is reported together", async () => {
    const { store, built, original } = await setup();
    appendFileSync(join(built.location, "outputs/A0-base/sc-01.0.txt"), "edited later\n");
    writeFileSync(
      join(built.location, "outputs/A0-base/sc-03.0.txt"),
      "synthetic output for A0-base on sc-03 (repetition 0)\n".replace("0", "O"),
    );
    rmSync(join(built.location, "outputs/A0-base/sc-02.0.txt"));

    const error = (await rescore(store, referenceAdapter, rescoreRequest(original)).catch(
      (e: unknown) => e,
    )) as ArtifactsNotVerifiedError;

    expect(error).toBeInstanceOf(ArtifactsNotVerifiedError);
    const byName = Object.fromEntries(error.problems.map((p) => [p.artifact, p]));
    expect(byName["run-1/A0-base/sc-01.0.txt"]).toMatchObject({ availability: "changed" });
    expect(byName["run-1/A0-base/sc-01.0.txt"]?.reason).toContain("bytes");
    expect(byName["run-1/A0-base/sc-03.0.txt"]).toMatchObject({
      availability: "changed",
      reason: "same size, different content",
    });
    expect(byName["run-1/A0-base/sc-02.0.txt"]).toMatchObject({ availability: "missing" });
    expect(error.problems).toHaveLength(3);
  });

  test("an output that changes after verification is refused when the scorer reads it, and nothing is stored", async () => {
    const { store, built, original } = await setup();
    const counts = JSON.stringify(store.counts());
    const racing = {
      ...referenceAdapter,
      assess: (request: Parameters<NonNullable<typeof referenceAdapter.assess>>[0]) => {
        // Verification has passed; the file then changes before the scorer reads it.
        appendFileSync(join(built.location, "outputs/A0-base/sc-01.0.txt"), "late edit\n");
        return referenceAdapter.assess?.(request) as ReturnType<NonNullable<typeof referenceAdapter.assess>>;
      },
    };
    await expect(rescore(store, racing, rescoreRequest(original))).rejects.toThrow(
      /sc-01\.0\.txt is changed/,
    );
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("a run read from somewhere else is verified there, and an output that is nowhere is unverifiable", async () => {
    const { store, original } = await setup();
    // A second copy of the source would be a second location; here the only location loses its outputs.
    const run = store.listRuns()[0];
    const locations = store.getVersion(run?.evidence?.id as never)?.locations ?? [];
    expect(locations).toHaveLength(1);
    rmSync(join(locations[0] as string, "outputs"), { recursive: true });
    await expect(rescore(store, referenceAdapter, rescoreRequest(original))).rejects.toBeInstanceOf(
      ArtifactsNotVerifiedError,
    );
  });
});

describe("a rescore is refused for evidence it cannot use", () => {
  test("an adapter that does not offer assess", async () => {
    const { store, original } = await setup();
    const { assess: _assess, ...rest } = referenceAdapter;
    const importOnly = {
      ...rest,
      capabilities: { ...rest.capabilities, operations: { import: { canSpend: false as const } } },
    };
    await expect(rescore(store, importOnly, rescoreRequest(original))).rejects.toBeInstanceOf(
      AssessNotOfferedError,
    );
  });

  test("an id that is not an assessment id, or an assessment that is not stored", async () => {
    const { store, built } = await setup();
    const run = store.getRun({ suite: "answers", key: { scheme: "native", runId: built.runId } })?.evidence;
    await expect(rescore(store, referenceAdapter, rescoreRequest(run?.id as never))).rejects.toThrow(
      /assessment record id/,
    );
    await expect(
      rescore(store, referenceAdapter, rescoreRequest(`assessment:sha256:${"0".repeat(64)}` as never)),
    ).rejects.toBeInstanceOf(BasisNotFoundError);
  });

  test("a request with a blank label or a timestamp that is not one is refused before anything is read", async () => {
    const { store, original } = await setup();
    const error = (await rescore(
      store,
      referenceAdapter,
      rescoreRequest(original, { label: " ", assessedAt: "yesterday" }),
    ).catch((e: unknown) => e)) as InvalidAssessmentRequestError;
    expect(error).toBeInstanceOf(InvalidAssessmentRequestError);
    expect(error.problems.length).toBeGreaterThanOrEqual(2);
  });

  test("evidence with conflicting versions of a trial", async () => {
    const { store, built, original } = await setup();
    // The same trial altered after the fact and imported again: two versions of one identity.
    const { alterSource, copySource, importFromAdapter } = await import("@assay/testing");
    const copy = copySource(built.location, workspace.directory());
    alterSource(copy);
    const report = await importFromAdapter(store, referenceAdapter, { location: copy });
    expect(report.conflicts).toBeGreaterThan(0);
    const error = (await rescore(store, referenceAdapter, rescoreRequest(original)).catch(
      (e: unknown) => e,
    )) as EvidenceNotUsableError;
    expect(error).toBeInstanceOf(EvidenceNotUsableError);
    expect(error.message).toContain("conflicting stored versions");
  });

  test("a member trial whose observation is not among those loaded is refused, not rescored over fewer trials", async () => {
    const { store, original } = await setup();
    const basis = assessmentOf(store, original);
    const dropped = (basis.members[0] as AssessmentRecord["members"][number]).trial;
    // A store that lists one trial fewer than the assessment judged (a listing narrower than its members).
    const narrowed = Object.create(store, {
      listObservations: {
        value: (query: Parameters<typeof store.listObservations>[0]) =>
          store.listObservations(query).filter((o) => o.identity !== dropped),
      },
    }) as typeof store;
    const counts = JSON.stringify(store.counts());
    const counted = counting(referenceAdapter);

    const error = (await rescore(narrowed, counted.adapter, rescoreRequest(original)).catch(
      (e: unknown) => e,
    )) as EvidenceNotUsableError;
    expect(error).toBeInstanceOf(EvidenceNotUsableError);
    expect(error.message).toContain("no saved observation in scope");
    expect(error.message).toContain(dropped);
    expect(counted.calls()).toBe(0);
    expect(JSON.stringify(store.counts())).toBe(counts);
  });
});

describe("what the adapter returns is checked before anything is stored", () => {
  const returning = (
    change: (
      records: Awaited<ReturnType<NonNullable<typeof referenceAdapter.assess>>>["records"],
    ) => unknown[],
  ) => ({
    ...referenceAdapter,
    assess: async (request: Parameters<NonNullable<typeof referenceAdapter.assess>>[0]) => {
      const output = (await referenceAdapter.assess?.(request)) as Awaited<
        ReturnType<NonNullable<typeof referenceAdapter.assess>>
      >;
      return { ...output, records: change(output.records) as never };
    },
  });

  test("an assessment with the original's identity is refused, not stored as another version", async () => {
    const { store, original } = await setup();
    const counts = JSON.stringify(store.counts());
    const originalRecord = assessmentOf(store, original);
    const replacing = returning((records) =>
      records.map((r) =>
        r.kind === "assessment"
          ? { ...r, label: originalRecord.label, evaluator: originalRecord.evaluator }
          : r,
      ),
    );
    const error = (await rescore(store, replacing, rescoreRequest(original, { label: "original" })).catch(
      (e: unknown) => e,
    )) as InvalidAssessOutputError;
    expect(error).toBeInstanceOf(InvalidAssessOutputError);
    expect(error.problems.join("\n")).toContain("identity of the one rescored");
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("records of another kind, records that link their own source, and an evaluation of an unseen observation", async () => {
    const { store, original } = await setup();
    const counts = JSON.stringify(store.counts());
    const bad = returning((records) => [
      ...records.map((r) =>
        r.kind === "evaluation" ? { ...r, source: `source:sha256:${"1".repeat(64)}` } : r,
      ),
      store.listRuns()[0]?.evidence?.record,
    ]);
    const error = (await rescore(store, bad, rescoreRequest(original)).catch(
      (e: unknown) => e,
    )) as InvalidAssessOutputError;
    expect(error).toBeInstanceOf(InvalidAssessOutputError);
    const text = error.problems.join("\n");
    expect(text).toContain("a run record was returned");
    expect(text).toContain("sets source");
    expect(JSON.stringify(store.counts())).toBe(counts);

    const unseen = returning((records) =>
      records.map((r) =>
        r.kind === "evaluation" ? { ...r, observation: `observation:sha256:${"2".repeat(64)}` } : r,
      ),
    );
    const second = (await rescore(store, unseen, rescoreRequest(original)).catch(
      (e: unknown) => e,
    )) as InvalidAssessOutputError;
    expect(second.problems.join("\n")).toContain("was not handed over");
  });

  test("a scorer that does not state its own revision and dirty state is refused", async () => {
    const { store, original } = await setup();
    const anonymous = returning((records) =>
      records.map((r) => {
        if (r.kind !== "assessment") return r;
        const { scorer: _scorer, ...settings } = r.settings as Record<string, unknown>;
        return { ...r, settings };
      }),
    );
    const error = (await rescore(store, anonymous, rescoreRequest(original)).catch(
      (e: unknown) => e,
    )) as InvalidAssessOutputError;
    expect(error.problems.join("\n")).toContain("settings.scorer");
  });

  test("a different result under a label that already holds one is refused, never stored as a second version", async () => {
    const { store, original } = await setup();
    await rescore(store, referenceAdapter, rescoreRequest(original));
    const counts = JSON.stringify(store.counts());
    const error = (await rescore(
      store,
      referenceAdapter,
      rescoreRequest(original, { settings: { expectationRevision: "v2" } }),
    ).catch((e: unknown) => e)) as AssessmentIdentityTakenError;
    expect(error).toBeInstanceOf(AssessmentIdentityTakenError);
    expect(error.message).toContain("use another label");
    expect(error.afterRun).toBe(false);
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("a scorer that cannot spend and was run before the clash was found says it ran, with no usage", async () => {
    const { store, original } = await setup();
    const counted = counting(referenceAdapter);
    await rescore(store, counted.adapter, rescoreRequest(original, { evaluator: { id: "gates" } }));
    const error = (await rescore(
      store,
      counted.adapter,
      rescoreRequest(original, { evaluator: { id: "gates" }, settings: { expectationRevision: "v2" } }),
    ).catch((e: unknown) => e)) as AssessmentIdentityTakenError;
    expect(error).toBeInstanceOf(AssessmentIdentityTakenError);
    expect(counted.calls()).toBe(2);
    expect(error.afterRun).toBe(true);
    expect(error.usage).toBeUndefined();
  });

  test("an identity held by an assessment no rescore made is refused before the judge is dispatched", async () => {
    const { store, original } = await setup();
    const basis = assessmentOf(store, original);
    // An assessment that was imported as it stands (it names no attempt) under the identity the judge would take.
    const held: AssessmentRecord = {
      ...basis,
      label: "judged",
      evaluator: { ...basis.evaluator, id: "synthetic-judge", revision: "1" },
    };
    store.importRecords([held]);
    const counts = JSON.stringify(store.counts());
    const counted = counting(syntheticJudgeAdapter());
    const error = (await rescore(
      store,
      counted.adapter,
      rescoreRequest(original, {
        evaluator: { id: "synthetic-judge", revision: "1" },
        label: "judged",
        spend: { authorized: true, capUsd: 1 },
      }),
    ).catch((e: unknown) => e)) as AssessmentIdentityTakenError;
    expect(error).toBeInstanceOf(AssessmentIdentityTakenError);
    expect(error.afterRun).toBe(false);
    expect(error.usage).toBeUndefined();
    expect(counted.calls()).toBe(0);
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("an adapter that tries to change the evidence it was handed is stopped: the copies are frozen", async () => {
    const { store, original } = await setup();
    const meddling = {
      ...referenceAdapter,
      assess: async (request: Parameters<NonNullable<typeof referenceAdapter.assess>>[0]) => {
        (request.run.record.warnings as unknown[]).push({ code: "x", message: "y" });
        return referenceAdapter.assess?.(request) as ReturnType<NonNullable<typeof referenceAdapter.assess>>;
      },
    };
    const before = JSON.stringify(store.counts());
    await expect(rescore(store, meddling, rescoreRequest(original))).rejects.toThrow(TypeError);
    expect(JSON.stringify(store.counts())).toBe(before);
    expect(recordId(store.listRuns()[0]?.evidence?.record as never)).toBe(
      store.listRuns()[0]?.evidence?.id as never,
    );
  });
});

describe("money that was spent for a result that could not be stored", () => {
  const judged = { evaluator: { id: "synthetic-judge" }, spend: { authorized: true, capUsd: 1 } };

  test("an identity already held is found before the adapter runs when the request names the revision", async () => {
    const { store, original } = await setup();
    const counted = counting(syntheticJudgeAdapter());
    const request = (settings: Record<string, string>) =>
      rescoreRequest(original, {
        ...judged,
        evaluator: { id: "synthetic-judge", revision: "1" },
        label: "judged",
        settings,
      });
    await rescore(store, counted.adapter, request({ rubric: "v1" }));
    expect(counted.calls()).toBe(1);
    const counts = JSON.stringify(store.counts());

    // The same request again is a no-op (the adapter still runs: nothing says it would be the same).
    expect((await rescore(store, counted.adapter, request({ rubric: "v1" }))).report.stored).toBe(0);
    expect(counted.calls()).toBe(2);

    // The same label and revision for other settings cannot be stored, so nothing is paid for.
    const error = (await rescore(store, counted.adapter, request({ rubric: "v2" })).catch(
      (e: unknown) => e,
    )) as AssessmentIdentityTakenError;
    expect(error).toBeInstanceOf(AssessmentIdentityTakenError);
    expect(error.usage).toBeUndefined();
    expect(error.afterRun).toBe(false);
    expect(counted.calls()).toBe(2);
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("an identity found taken only after the adapter ran carries the usage it reported", async () => {
    const { store, original } = await setup();
    const counted = counting(syntheticJudgeAdapter());
    const request = (rubric: string) =>
      rescoreRequest(original, { ...judged, label: "judged", settings: { rubric } });
    await rescore(store, counted.adapter, request("v1"));
    const counts = JSON.stringify(store.counts());

    // No revision was named, so which identity the judge would produce is the judge's to say.
    const error = (await rescore(store, counted.adapter, request("v2")).catch(
      (e: unknown) => e,
    )) as AssessmentIdentityTakenError;
    expect(error).toBeInstanceOf(AssessmentIdentityTakenError);
    expect(counted.calls()).toBe(2);
    expect(error.afterRun).toBe(true);
    expect(error.usage).toMatchObject({ calls: 6, cost: { basis: "billed" } });
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("an invalid output carries the usage the adapter reported", async () => {
    const { store, original } = await setup();
    const counts = JSON.stringify(store.counts());
    const error = (await rescore(
      store,
      syntheticJudgeAdapter({ fault: "invalid-output" }),
      rescoreRequest(original, { ...judged, label: "judged" }),
    ).catch((e: unknown) => e)) as InvalidAssessOutputError;
    expect(error).toBeInstanceOf(InvalidAssessOutputError);
    expect(error.usage).toMatchObject({ calls: 6, cost: { basis: "billed" } });
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("a usage the adapter reports that is not one is reported as the fault it is, never echoed as what was spent", async () => {
    const { store, original } = await setup();
    const counts = JSON.stringify(store.counts());
    const inner = syntheticJudgeAdapter();
    const reporting = (usage: unknown) =>
      ({
        ...inner,
        assess: async (request: Parameters<NonNullable<typeof inner.assess>>[0]) => ({
          ...(await (inner.assess as NonNullable<typeof inner.assess>)(request)),
          usage,
        }),
      }) as typeof inner;
    for (const usage of [
      { calls: 6, cost: { basis: "billed", usd: -1 } },
      { calls: Number.NaN, cost: { basis: "not_billed" } },
      { calls: 6 },
    ]) {
      const error = (await rescore(
        store,
        reporting(usage),
        rescoreRequest(original, { ...judged, label: "judged" }),
      ).catch((e: unknown) => e)) as InvalidAssessOutputError;
      expect(error).toBeInstanceOf(InvalidAssessOutputError);
      expect(error.problems.join("\n")).toContain("usage ");
      expect(error.usage).toBeUndefined();
    }
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("a store that cannot take the records is reported with the usage too", async () => {
    const { store, original } = await setup();
    const failing = Object.create(store, {
      importRecords: {
        value: () => {
          throw new Error("disk full");
        },
      },
    }) as typeof store;
    const error = (await rescore(
      failing,
      syntheticJudgeAdapter(),
      rescoreRequest(original, { ...judged, label: "judged" }),
    ).catch((e: unknown) => e)) as AssessmentNotStoredError;
    expect(error).toBeInstanceOf(AssessmentNotStoredError);
    expect(error.message).toContain("disk full");
    expect(error.usage).toMatchObject({ calls: 6 });
  });
});
