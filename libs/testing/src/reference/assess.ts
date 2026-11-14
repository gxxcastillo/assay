import { createHash } from "node:crypto";
import { AssessRefusedError } from "@assay/adapter-contract";
import type { AssessOutput, AssessRequest, AssessedTrial, ScorerState } from "@assay/adapter-contract";
import { SCHEMA_VERSIONS, digestJson, identityKey, known, recordId } from "@assay/records";
import type {
  AssessmentRecord,
  CriterionResult,
  Digest,
  EvaluationRecord,
  Evaluator,
  Json,
} from "@assay/records";
import { METRICS, populationMetrics } from "./metrics";

// The reference adapter's `assess`: a deterministic, local rescore of saved outputs under corrected
// checks. The original scorer (evaluator `gates`, revision 3) reported a gate failed on some trials;
// `gates` revision 4 judges the same four gates from the output text itself. It reads the outputs
// only through the verified accessors Assay hands it, never the source files, and it reads no clock.

/** The code revision of the invented corrected scorer. */
export const REFERENCE_SCORER_COMMIT = "5c0de42";
export const REFERENCE_SCORER_REVISION = "4";

const MAX_BYTES = 200;

const scorerState = (): ScorerState => ({ commit: REFERENCE_SCORER_COMMIT, dirty: false, changedPaths: [] });

const hex = (text: string): string => createHash("sha256").update(text).digest("hex");

const asObject = (value: Json): Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};

/** The four corrected gates over one output. */
function gates(text: string, bytes: number, armId: string, scenarioId: string): CriterionResult[] {
  const state = (ok: boolean): CriterionResult["state"] => (ok ? "passed" : "failed");
  return [
    { criterion: "gate-1", state: state(text.trim() !== "") },
    { criterion: "gate-2", state: state(text.includes(scenarioId)) },
    { criterion: "gate-3", state: state(text.includes(armId)) },
    { criterion: "gate-4", state: state(bytes <= MAX_BYTES) },
  ];
}

async function responseText(trial: AssessedTrial): Promise<{ text: string; bytes: number } | undefined> {
  const output = trial.outputs.find((o) => o.role === "response");
  if (output === undefined) return undefined;
  const bytes = await output.bytes();
  return { text: new TextDecoder().decode(bytes), bytes: bytes.byteLength };
}

export async function assessSource(request: AssessRequest): Promise<AssessOutput> {
  const { evaluator: wanted } = request;
  if (
    wanted.id !== "gates" ||
    (wanted.revision !== undefined && wanted.revision !== REFERENCE_SCORER_REVISION)
  ) {
    throw new AssessRefusedError(
      `the reference adapter offers evaluator gates@${REFERENCE_SCORER_REVISION}, not ${wanted.id}@${wanted.revision ?? "(current)"}`,
    );
  }
  const settings = asObject(request.settings);
  const revision =
    typeof settings.expectationRevision === "string" ? settings.expectationRevision : undefined;
  const basis = request.basis.record;

  const evaluator: Evaluator = {
    id: "gates",
    revision: REFERENCE_SCORER_REVISION,
    kind: "deterministic",
    scorerCommit: known(REFERENCE_SCORER_COMMIT),
  };
  const evaluations: EvaluationRecord[] = [];
  // Every handed trial is scored or listed here with the reason, so the population is accounted for.
  const unassessed: { trial: string; reason: string }[] = [];
  const skip = (trial: AssessedTrial, reason: string): void => {
    unassessed.push({ trial: trial.identity, reason });
  };
  for (const trial of request.trials) {
    const { key } = trial.observation;
    if (trial.judged === undefined) {
      skip(trial, "the assessment being rescored holds no judgment of this trial");
      continue;
    }
    if (trial.observation.outcome !== "completed") {
      skip(trial, `the trial did not complete (${trial.observation.outcome}), so it has no output to score`);
      continue;
    }
    if (key.scheme !== "native") {
      skip(trial, "the trial is a legacy case with no scenario identity to check");
      continue;
    }
    const read = await responseText(trial);
    if (read === undefined) {
      skip(trial, "the trial saved no response output");
      continue;
    }
    const checked = gates(read.text, read.bytes, key.armId, key.scenarioId);
    // A rubric the original left to a reviewer stays with a reviewer: a deterministic scorer cannot judge it.
    const rubric: CriterionResult[] = trial.judged.evaluation.results.some((r) => r.criterion === "rubric")
      ? [{ criterion: "rubric", state: "not_evaluated" }]
      : [];
    const results = [...checked, ...rubric];
    const passed = checked.filter((r) => r.state === "passed").length;
    evaluations.push({
      kind: "evaluation",
      schemaVersion: SCHEMA_VERSIONS.evaluation,
      project: request.project,
      suite: trial.observation.suite,
      trial: identityKey(trial.observation),
      observation: trial.id,
      sourceEvaluationId: `rescore-${hex(`${request.label}|${trial.identity}`).slice(0, 12)}`,
      evaluator,
      // The scorer is corrected; the expectations are the run's own unless the caller says they moved.
      expectations:
        revision === undefined
          ? trial.judged.evaluation.expectations
          : known(digestJson(`expectations:${revision}`) as Digest),
      results,
      metrics: METRICS.map((m) => ({
        ...m,
        value:
          m.name === "gates_passed"
            ? { state: "computed", value: passed }
            : m.name === "gates_total"
              ? { state: "computed", value: checked.length }
              : m.name === "pending_review"
                ? { state: "computed", value: rubric.length }
                : { state: "computed", value: passed / checked.length },
      })),
    });
  }
  evaluations.sort((a, b) => (a.trial < b.trial ? -1 : 1));

  const assessment: AssessmentRecord = {
    kind: "assessment",
    schemaVersion: SCHEMA_VERSIONS.assessment,
    project: request.project,
    suite: basis.suite,
    run: basis.run,
    ...(basis.armId === undefined ? {} : { armId: basis.armId }),
    label: request.label,
    evaluator,
    expectationVersion: revision === undefined ? basis.expectationVersion : known(`expectations-${revision}`),
    settings: {
      ...settings,
      checks: "corrected",
      scorer: scorerState() as unknown as Json,
      ...(unassessed.length === 0 ? {} : { unassessed }),
    },
    expectedTrials: basis.expectedTrials,
    members: evaluations.map((e) => ({
      trial: e.trial,
      evaluation: recordId(e),
      basis: "original" as const,
    })),
    metrics: populationMetrics(evaluations),
  };
  return { records: [...evaluations, assessment] };
}
