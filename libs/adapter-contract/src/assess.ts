import { canonicalJson, identityKey, operationUsageProblems, recordId, validateRecord } from "@assay/records";
import type {
  AnyRecord,
  ArtifactRecord,
  AssessmentRecord,
  EvaluationRecord,
  Json,
  ObservationRecord,
  OperationUsage,
  RecordId,
  RunRecord,
} from "@assay/records";
import type { AssessDeclaration } from "./adapter";

// The `assess` operation: Assay reads saved evidence from its store, verifies the artifacts, and hands
// the adapter that verified evidence. The adapter scores it and returns plain records for a NEW
// assessment. It never touches the store or the source files; Assay stores what it returns, with an
// attempt record, after checking it with `parseAssessOutput`.

/** Which scorer to apply. Assay does not interpret it; the adapter does, and refuses one it does not offer. */
export interface EvaluatorReference {
  readonly id: string;
  /** The revision wanted; absent means the adapter's current one. */
  readonly revision?: string;
}

/**
 * The state of the scorer's code when it ran, recorded under `settings.scorer` of the new assessment
 * (the evaluator's own `scorerCommit` must be that commit). The run's commit is never a scorer
 * attribution for a new assessment.
 */
export interface ScorerState {
  readonly commit: string;
  readonly dirty: boolean;
  readonly changedPaths?: readonly string[];
}

/** One saved output of a trial, verified by Assay before the call. */
export interface AssessedOutput {
  readonly role: string;
  readonly artifact: RecordId<"artifact">;
  readonly record: ArtifactRecord;
  /**
   * The artifact's bytes. Reading re-checks the digest over the bytes returned, so a file that
   * changed after verification fails here (an `ArtifactReadError`) instead of being scored.
   */
  bytes(): Promise<Uint8Array>;
}

/** One saved trial of the run (and arm) being reassessed. */
export interface AssessedTrial {
  /** The observation's identity key; an evaluation's `trial`. */
  readonly identity: string;
  /** The exact observation version handed over; an evaluation must name it in `observation`. */
  readonly id: RecordId<"observation">;
  readonly observation: ObservationRecord;
  readonly outputs: readonly AssessedOutput[];
  /** What the assessment being rescored holds for this trial, when it holds anything. */
  readonly judged?: {
    readonly id: RecordId<"evaluation">;
    readonly evaluation: EvaluationRecord;
    readonly basis: "original" | "amended" | "carried_forward";
  };
}

/**
 * Everything an `assess` call may read. The records are copies Assay will not read back: mutating
 * them changes nothing, and Assay hands them frozen so that an attempt to throws.
 */
export interface AssessRequest {
  readonly project: string;
  /** When the assessment is made (ISO 8601 with a time zone). Supplied by the caller; an adapter reads no clock. */
  readonly assessedAt: string;
  /** The new assessment's label, part of its identity; the returned assessment must carry it. */
  readonly label: string;
  readonly evaluator: EvaluatorReference;
  /** Settings the caller wants the scorer to apply; plain JSON the adapter interprets and records. */
  readonly settings: Json;
  readonly run: { readonly id: RecordId<"run">; readonly record: RunRecord };
  /** The assessment being rescored. It stays as it is. */
  readonly basis: { readonly id: RecordId<"assessment">; readonly record: AssessmentRecord };
  /** The trials in scope, in a fixed order, with their verified outputs. */
  readonly trials: readonly AssessedTrial[];
  /** Present only for a spending operation that was authorized; the project's cap, when one was given. */
  readonly spend?: { readonly capUsd?: number };
}

/** What a model-based scorer used, reported by the adapter. Required from an adapter that can spend. */
export type AssessUsage = OperationUsage;

export interface AssessOutput {
  /**
   * The records of the new assessment: its per-trial evaluations and exactly one assessment, and
   * nothing else. Assay adds the `source` link, so they leave it unset.
   */
  readonly records: readonly AnyRecord[];
  /** Calls, tokens, and cost. Present if and only if the adapter declares that it can spend. */
  readonly usage?: AssessUsage;
}

/**
 * Thrown by an adapter's `assess` when the project's own rules forbid the reassessment or the
 * scorer asked for is not one it offers. Nothing was scored.
 */
export class AssessRefusedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`assessment refused by the adapter: ${reason}`);
    this.name = "AssessRefusedError";
    this.reason = reason;
  }
}

/** Matches by name as well as class so an adapter built against another copy of this package is recognised. */
export function isAssessRefused(error: unknown): error is AssessRefusedError {
  return (
    error instanceof AssessRefusedError || (error instanceof Error && error.name === "AssessRefusedError")
  );
}

export type ParsedAssessOutput =
  | {
      readonly ok: true;
      readonly assessment: AssessmentRecord;
      readonly evaluations: readonly EvaluationRecord[];
    }
  | { readonly ok: false; readonly problems: readonly string[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Problems with the scorer state in an assessment's settings, empty when it is stated well. */
function scorerProblems(assessment: AssessmentRecord): string[] {
  const settings = assessment.settings;
  const scorer = isObject(settings) ? settings.scorer : undefined;
  const commit = assessment.evaluator.scorerCommit;
  const problems: string[] = [];
  if (commit.state !== "known") {
    problems.push(
      "the evaluator's scorerCommit must be known: a new assessment records its own scorer revision",
    );
  }
  if (!isObject(scorer)) {
    problems.push("settings.scorer must state the scorer's { commit, dirty } (and changedPaths when dirty)");
    return problems;
  }
  if (typeof scorer.commit !== "string" || scorer.commit.trim() === "") {
    problems.push("settings.scorer.commit must be the scorer's code revision");
  } else if (commit.state === "known" && commit.value !== scorer.commit) {
    problems.push("settings.scorer.commit differs from the evaluator's scorerCommit");
  }
  if (typeof scorer.dirty !== "boolean") {
    problems.push("settings.scorer.dirty must say whether the scorer's working tree had uncommitted changes");
  }
  if (
    scorer.changedPaths !== undefined &&
    !(Array.isArray(scorer.changedPaths) && scorer.changedPaths.every((p) => typeof p === "string"))
  ) {
    problems.push("settings.scorer.changedPaths must be a list of paths");
  }
  return problems;
}

/** Names at most three of the trials, then how many more. */
const some = (items: readonly string[]): string =>
  `${items.slice(0, 3).join(", ")}${items.length > 3 ? `, and ${items.length - 3} more` : ""}`;

/**
 * Whether the new assessment covers the population it was handed. Every handed trial is either a
 * member or listed in `settings.unassessed` with the reason it was not scored, so a subset is never
 * mistaken for the whole population; at least one trial is scored; and nothing unknown is listed.
 */
export function assessCoverageProblems(request: AssessRequest, assessment: AssessmentRecord): string[] {
  const problems: string[] = [];
  const handed = new Set(request.trials.map((t) => t.identity));
  const members = new Set(assessment.members.map((m) => m.trial));
  if (members.size === 0) {
    problems.push("the assessment holds no member: at least one handed trial must be scored");
  }

  const settings = assessment.settings;
  const listed: unknown = isObject(settings) ? settings.unassessed : undefined;
  const unassessed = new Set<string>();
  if (listed !== undefined && !Array.isArray(listed)) {
    problems.push("settings.unassessed must be a list of { trial, reason }");
  } else {
    (listed ?? []).forEach((entry: unknown, index: number) => {
      if (
        !isObject(entry) ||
        typeof entry.trial !== "string" ||
        typeof entry.reason !== "string" ||
        entry.reason.trim() === ""
      ) {
        problems.push(
          `settings.unassessed[${index}] must be { trial: <trial identity>, reason: <why it was not scored> }`,
        );
        return;
      }
      if (!handed.has(entry.trial)) {
        problems.push(`settings.unassessed names trial ${entry.trial}, which was not handed over`);
      } else if (members.has(entry.trial)) {
        problems.push(`trial ${entry.trial} is both a member and listed in settings.unassessed`);
      } else if (unassessed.has(entry.trial)) {
        problems.push(`trial ${entry.trial} is listed twice in settings.unassessed`);
      }
      unassessed.add(entry.trial);
    });
  }

  const uncovered = [...handed].filter((trial) => !members.has(trial) && !unassessed.has(trial));
  if (uncovered.length > 0) {
    problems.push(
      `${uncovered.length} handed trial(s) are neither scored nor listed in settings.unassessed with a reason: ${some(uncovered)}`,
    );
  }
  return problems;
}

/**
 * Checks that what an adapter returned from `assess` is a new assessment of the population it was
 * handed, and splits it. Pure; Assay calls it before storing anything, and the conformance suite
 * calls it on an adapter's output. Every problem found is reported.
 *
 * - Valid records of this project: one assessment and its evaluations, nothing else, with no `source`
 *   link (Assay adds it).
 * - The same suite, run, and arm as the assessment being rescored; the requested label; an identity
 *   that is not the original's; no `supersedes`, and every member `original` (a rescore is a new
 *   population, not an amendment).
 * - Its own evaluator: deterministic or ai, one identity shared by the assessment and every
 *   evaluation, with a known scorer commit and `settings.scorer` stating commit and dirty state. An
 *   ai evaluator needs an adapter that declares it can spend.
 * - Every evaluation judges exactly an observation version it was handed, is a member, and has an
 *   identity of its own (none is one of the original's evaluations); every member is one of them.
 * - It covers the population it was handed: at least one member, and every handed trial is a member
 *   or is listed in `settings.unassessed` as `[{ trial, reason }]` (the trial's identity, as
 *   `AssessedTrial.identity`, and why it was not scored); nothing else is listed there. A subset is
 *   never presented as the whole population.
 * - `usage` is present if and only if the adapter declares that it can spend, and when present is a
 *   valid usage: a non-negative whole number of calls, token counts that are non-negative whole
 *   numbers when given, and a cost that is billed (a finite, non-negative amount), not billed, or
 *   unknown with a reason.
 */
export function parseAssessOutput(
  request: AssessRequest,
  declaration: AssessDeclaration,
  output: AssessOutput,
): ParsedAssessOutput {
  const problems: string[] = [];
  // What the adapter says it used is checked first, by the rules of the attempt record's usage, so
  // that nothing unchecked is ever recorded or repeated as fact.
  const usageIssues =
    output?.usage === undefined ? [] : operationUsageProblems(output.usage).map((p) => `usage ${p}`);
  const records: unknown = output?.records;
  if (!Array.isArray(records)) {
    return { ok: false, problems: [...usageIssues, "records must be a list of records"] };
  }

  const valid: AnyRecord[] = [];
  records.forEach((record, index) => {
    const result = validateRecord(record);
    if (!result.ok) {
      for (const issue of result.issues.slice(0, 3)) {
        problems.push(`record ${index}: ${issue.path || "(record)"}: ${issue.message}`);
      }
      return;
    }
    valid.push(result.record);
  });
  if (problems.length > 0) return { ok: false, problems: [...usageIssues, ...problems] };

  const assessments = valid.filter((r): r is AssessmentRecord => r.kind === "assessment");
  const evaluations = valid.filter((r): r is EvaluationRecord => r.kind === "evaluation");
  for (const record of valid) {
    if (record.kind !== "assessment" && record.kind !== "evaluation") {
      problems.push(
        `a ${record.kind} record was returned; assess returns an assessment and its evaluations only`,
      );
    } else if (record.source !== undefined) {
      problems.push(`a ${record.kind} record sets source; Assay links the attempt record itself`);
    }
    if (record.project !== request.project) {
      problems.push(
        `a ${record.kind} record belongs to project ${JSON.stringify(record.project)}, not ${JSON.stringify(request.project)}`,
      );
    }
  }
  const [assessment] = assessments;
  if (assessments.length !== 1 || assessment === undefined) {
    problems.push(`expected exactly one assessment, found ${assessments.length}`);
    return { ok: false, problems: [...usageIssues, ...problems] };
  }

  const basis = request.basis.record;
  if (assessment.suite !== basis.suite)
    problems.push("the assessment is in another suite than the one rescored");
  if (canonicalJson(assessment.run) !== canonicalJson(basis.run)) {
    problems.push("the assessment is of another run than the one rescored");
  }
  if ((assessment.armId ?? null) !== (basis.armId ?? null)) {
    problems.push("the assessment is of another arm than the one rescored");
  }
  if (assessment.label !== request.label) {
    problems.push(
      `the assessment's label is ${JSON.stringify(assessment.label)}, not the requested ${JSON.stringify(request.label)}`,
    );
  }
  if (identityKey(assessment) === identityKey(basis)) {
    problems.push("the assessment has the identity of the one rescored; a rescore is a new assessment");
  }
  if (assessment.supersedes !== undefined) problems.push("a rescore does not supersede an assessment");
  if (assessment.members.some((m) => m.basis !== "original")) {
    problems.push("every member of a rescore must have basis original");
  }

  const evaluator = assessment.evaluator;
  if (evaluator.kind === "human")
    problems.push("a rescore is made by a scorer, not recorded as a human judgment");
  if (evaluator.kind === "ai" && !declaration.canSpend) {
    problems.push("the evaluator is ai but the adapter does not declare that assess can spend");
  }
  problems.push(...scorerProblems(assessment));

  const handed = new Map(request.trials.map((t) => [t.id, t.identity]));
  const original = new Set(
    request.trials.flatMap((t) => (t.judged === undefined ? [] : [identityKey(t.judged.evaluation)])),
  );
  const byId = new Map<string, EvaluationRecord>();
  const identities = new Set<string>();
  for (const evaluation of evaluations) {
    byId.set(recordId(evaluation), evaluation);
    const identity = identityKey(evaluation);
    if (identities.has(identity))
      problems.push(`two evaluations share the identity of trial ${evaluation.trial}`);
    identities.add(identity);
    if (original.has(identity)) {
      problems.push(`an evaluation of trial ${evaluation.trial} has the identity of an original evaluation`);
    }
    if (canonicalJson(evaluation.evaluator) !== canonicalJson(evaluator)) {
      problems.push(
        `the evaluation of trial ${evaluation.trial} names a different evaluator than the assessment`,
      );
    }
    if (evaluation.suite !== assessment.suite)
      problems.push(`the evaluation of trial ${evaluation.trial} is in another suite`);
    if (evaluation.supersedes !== undefined)
      problems.push(`the evaluation of trial ${evaluation.trial} supersedes another`);
    const judged = handed.get(evaluation.observation);
    if (judged === undefined) {
      problems.push(
        `the evaluation of trial ${evaluation.trial} judges an observation version that was not handed over`,
      );
    } else if (judged !== evaluation.trial) {
      problems.push(
        `an evaluation says it judges trial ${evaluation.trial} but names an observation of ${judged}`,
      );
    }
  }
  const memberIds = new Set<string>();
  for (const member of assessment.members) {
    memberIds.add(member.evaluation);
    const evaluation = byId.get(member.evaluation);
    if (evaluation === undefined) {
      problems.push(`member ${member.trial} names an evaluation that was not returned`);
    } else if (evaluation.trial !== member.trial) {
      problems.push(`member ${member.trial} names an evaluation of trial ${evaluation.trial}`);
    }
  }
  for (const id of byId.keys()) {
    if (!memberIds.has(id)) problems.push("an evaluation was returned that the assessment does not hold");
  }

  problems.push(...assessCoverageProblems(request, assessment));

  if (declaration.canSpend) {
    if (output.usage === undefined) {
      problems.push("the adapter can spend, so assess must report its usage (zero calls included)");
    }
  } else if (output.usage !== undefined) {
    problems.push("the adapter declares that assess cannot spend but reported usage");
  }

  problems.push(...usageIssues);
  return problems.length > 0
    ? { ok: false, problems: [...new Set(problems)] }
    : { ok: true, assessment, evaluations };
}
