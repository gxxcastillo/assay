import { areCallsRecorded, countOutcomes, originOf, runNotices, summarizeCalls } from "@assay/inspect";
import { isIndependentRepetition, runIdentityKey, summarizeMembership } from "@assay/records";
import type {
  AssessmentRecord,
  CriterionResult,
  EvaluationRecord,
  ObservationRecord,
  RecordId,
  RunRecord,
} from "@assay/records";
import type { RunRef, Store, StoredEntry, Versioned } from "@assay/store";
import { AssessmentNotFoundError } from "./errors";
import type {
  CoverageReport,
  CriterionCoverage,
  CriterionTally,
  ReviewStatus,
  Side,
  SideContext,
  SideReport,
} from "./types";
import { compareText } from "./util";

// Reading one side of a comparison out of the store and counting what it holds. Nothing here writes,
// and every store read goes through the store's own access check.

/** The evaluation a population holds for a trial, and how it got there. */
export interface Member {
  readonly basis: "original" | "amended" | "carried_forward";
  readonly evaluationId: RecordId<"evaluation">;
  readonly evaluation: EvaluationRecord;
  /** Whether more than one version of this evaluation's identity is stored. */
  readonly conflict: boolean;
}

/**
 * One trial a side reads: the observation, and its member evaluation if the population holds one. A
 * trial is in scope when it belongs to the assessment's run (and arm, when it names one). A member
 * whose trial is outside that scope is read by identity so it is not lost, but it is not in scope: it
 * is in no case, adds to no repetition count, and is reported (`member_out_of_scope`).
 */
export interface Unit {
  readonly identity: string;
  /** The case the trial would belong to in this side's key space; for a trial out of scope, the case it must not be merged into. */
  readonly caseKey: string;
  readonly inScope: boolean;
  readonly observation: Versioned<ObservationRecord>;
  readonly member: Member | undefined;
  /**
   * How many of the observation's output artifacts are copies the user deleted. The judgments of the
   * trial were made on those outputs and can no longer be checked against them, so evidence resting
   * on them is not intact.
   */
  readonly deletedOutputs: number;
}

export interface ResolvedSide {
  readonly side: Side;
  readonly entry: StoredEntry<AssessmentRecord>;
  readonly assessment: AssessmentRecord;
  readonly run: Versioned<RunRecord> | undefined;
  readonly runIdentity: string;
  readonly units: readonly Unit[];
  /** Members whose observation or evaluation could not be read. */
  readonly unresolved: number;
  /**
   * Which space the side's case keys live in; null when it holds no observations or mixes spaces.
   * Two sides' keys can be paired only inside one space: a scenario id, an arm-qualified scenario id
   * (an assessment that names no arm spans arms), or a legacy case key.
   */
  readonly keySpace: CaseKeySpace | null;
  readonly perCase: boolean;
  readonly context: SideContext;
  readonly report: SideReport;
}

/** The space a side's case keys live in. */
export type CaseKeySpace = "scenario" | "arm_scenario" | "legacy";

const KEY_SPACE_NAMES: Record<CaseKeySpace, string> = {
  scenario: "scenario ids of one arm",
  arm_scenario: "arm-qualified scenario ids (the assessment names no arm)",
  legacy: "legacy case keys",
};

export const describeKeySpace = (space: CaseKeySpace | null): string =>
  space === null ? "mixed or no case keys" : KEY_SPACE_NAMES[space];

const keySpaceOf = (observation: ObservationRecord, spansArms: boolean): CaseKeySpace =>
  observation.key.scheme === "legacy" ? "legacy" : spansArms ? "arm_scenario" : "scenario";

/**
 * The case a trial belongs to. A native trial's case is its scenario; when the assessment does not
 * name an arm and so spans arms, the arm is part of the key (the same scenario under two arms is two
 * cases), written `arm/scenario` with backslash and slash escaped inside the arm id, so that the first
 * unescaped slash always ends the arm and no two (arm, scenario) pairs share a key. Ids without those
 * characters read as plain `arm/scenario`. A legacy trial's case is its case key.
 */
function caseKeyOf(observation: ObservationRecord, spansArms: boolean): string {
  const { key } = observation;
  if (key.scheme === "legacy") return key.caseKey;
  if (!spansArms) return key.scenarioId;
  return `${key.armId.replace(/[\\/]/g, (c) => `\\${c}`)}/${key.scenarioId}`;
}

export function repetitionOf(observation: ObservationRecord): number {
  return observation.key.scheme === "native" ? observation.key.repetition : 0;
}

const NONE: CriterionTally = { passed: 0, notMet: 0, failed: 0, unevaluated: 0, inapplicable: 0, missing: 0 };

const TALLY_FIELD = {
  passed: "passed",
  failed: "notMet",
  error: "failed",
  not_evaluated: "unevaluated",
  inapplicable: "inapplicable",
} as const satisfies Record<CriterionResult["state"], keyof CriterionTally>;

/** Adds one criterion result (or its absence) to a tally. */
export function addResult(
  tally: CriterionTally,
  state: CriterionResult["state"] | "missing",
): CriterionTally {
  const field = state === "missing" ? "missing" : TALLY_FIELD[state];
  return { ...tally, [field]: tally[field] + 1 };
}

/** The tally of one criterion over some evaluations; an evaluation without the criterion counts as missing. */
export function tallyCriterion(criterion: string, evaluations: readonly EvaluationRecord[]): CriterionTally {
  let tally = NONE;
  for (const evaluation of evaluations) {
    const result = evaluation.results.find((r) => r.criterion === criterion);
    tally = addResult(tally, result === undefined ? "missing" : result.state);
  }
  return tally;
}

export const emptyTally = (): CriterionTally => NONE;

function sumTallies(tallies: readonly CriterionTally[]): CriterionTally {
  return tallies.reduce<CriterionTally>(
    (sum, t) => ({
      passed: sum.passed + t.passed,
      notMet: sum.notMet + t.notMet,
      failed: sum.failed + t.failed,
      unevaluated: sum.unevaluated + t.unevaluated,
      inapplicable: sum.inapplicable + t.inapplicable,
      missing: sum.missing + t.missing,
    }),
    NONE,
  );
}

function reviewStatus(pending: number, amended: number): ReviewStatus {
  if (pending === 0) return amended === 0 ? "not_needed" : "complete";
  return amended === 0 ? "pending" : "partial";
}

function coverageOf(
  assessment: AssessmentRecord,
  observations: readonly ObservationRecord[],
  units: readonly Unit[],
  unresolved: number,
): CoverageReport {
  const membership = summarizeMembership(assessment);
  const members = units.flatMap((u) => (u.member === undefined ? [] : [u.member]));
  const evaluations = members.map((m) => m.evaluation);
  const universe = [...new Set(evaluations.flatMap((e) => e.results.map((r) => r.criterion)))].sort(
    compareText,
  );
  const byCriterion: CriterionCoverage[] = universe.map((criterion) => ({
    criterion,
    evaluations: evaluations.length,
    tally: tallyCriterion(criterion, evaluations),
  }));
  const pending = evaluations.filter((e) => e.results.some((r) => r.state === "not_evaluated")).length;
  const outcomes = countOutcomes(observations);
  const expected = assessment.expectedTrials;
  const uncomputable = assessment.metrics.filter((m) => m.value.state === "uncomputable");
  return {
    perCase: assessment.members.length > 0 || observations.length > 0 ? "available" : "unavailable",
    units: {
      expected,
      observed: outcomes,
      assessed: assessment.members.length,
      unassessed: membership.unassessed ?? null,
      observedUnassessed: units.filter((u) => u.member === undefined).length,
      notObserved: expected.state === "known" ? Math.max(0, expected.value - outcomes.trials) : null,
      reused: observations.filter((o) => !isIndependentRepetition(o)).length,
      unresolved,
    },
    criteria: { total: sumTallies(byCriterion.map((c) => c.tally)), byCriterion },
    review: {
      status: reviewStatus(pending, membership.amended),
      pendingReview: pending,
      original: membership.original,
      amended: membership.amended,
      carriedForward: membership.carriedForward,
    },
    metrics: {
      computed: assessment.metrics.length - uncomputable.length,
      uncomputable: uncomputable.length,
      uncomputableNames: uncomputable.map((m) => m.name).sort(compareText),
    },
  };
}

/**
 * Reads one assessment version, the run it belongs to, the trials in scope (the arm's, when the
 * assessment names one), and the evaluations its members point at, and counts what they hold.
 * Throws `AssessmentNotFoundError` when `id` is not a stored assessment version.
 */
export function resolveSide(
  store: Store,
  side: Side,
  id: RecordId<"assessment">,
  select: Readonly<Record<string, RecordId>> | undefined,
): ResolvedSide {
  const found = store.getVersion(id);
  if (found === undefined) throw new AssessmentNotFoundError(id, null);
  if (found.record.kind !== "assessment") throw new AssessmentNotFoundError(id, found.record.kind);
  const entry = found as StoredEntry<AssessmentRecord>;
  const assessment = entry.record;

  const readOptions = select === undefined ? {} : { select };
  const runRef: RunRef = { suite: assessment.suite, key: assessment.run };
  const summary = store.getRun(runRef, readOptions);
  const run = summary?.evidence;
  const runIdentity = runIdentityKey(store.project, assessment.suite, assessment.run);

  const spansArms = assessment.armId === undefined;
  const observations = store.listObservations(
    { run: runRef, ...(assessment.armId === undefined ? {} : { armId: assessment.armId }) },
    readOptions,
  );
  const byIdentity = new Map(observations.map((o) => [o.identity, o]));

  let unresolved = 0;
  const outOfScope = new Set<string>();
  const members = new Map<string, Member>();
  for (const m of assessment.members) {
    const evaluation = store.getVersion(m.evaluation);
    if (evaluation === undefined || evaluation.record.kind !== "evaluation") {
      unresolved += 1;
      continue;
    }
    if (!byIdentity.has(m.trial)) {
      // A member whose trial is outside the run or arm in scope: read it by identity rather than lose
      // it, and mark it out of scope so that it joins no case and no repetition count.
      const stored = store.get(
        m.trial,
        select?.[m.trial] === undefined ? {} : { version: select[m.trial] as RecordId },
      );
      if (stored === undefined || stored.record.kind !== "observation") {
        unresolved += 1;
        continue;
      }
      const observation = stored as Versioned<ObservationRecord>;
      byIdentity.set(m.trial, observation);
      outOfScope.add(m.trial);
    }
    members.set(m.trial, {
      basis: m.basis,
      evaluationId: m.evaluation,
      evaluation: evaluation.record,
      conflict: evaluation.conflict,
    });
  }

  const deleted = new Set(store.deletions().map((d) => d.artifact));
  const units: Unit[] = [...byIdentity.values()]
    .map((observation) => ({
      identity: observation.identity,
      caseKey: caseKeyOf(observation.record, spansArms),
      inScope: !outOfScope.has(observation.identity),
      observation,
      member: members.get(observation.identity),
      deletedOutputs: observation.record.outputs.filter((o) => deleted.has(o.artifact)).length,
    }))
    .sort(
      (a, b) =>
        compareText(a.caseKey, b.caseKey) ||
        repetitionOf(a.observation.record) - repetitionOf(b.observation.record) ||
        compareText(a.identity, b.identity),
    );

  // Scope for counts: the run's trials for the arm. Members outside it are read but not counted as observed.
  const scoped = observations.map((o) => o.record);
  const coverage = coverageOf(assessment, scoped, units, unresolved);
  const spaces = new Set(
    units.filter((u) => u.inScope).map((u) => keySpaceOf(u.observation.record, spansArms)),
  );
  const keySpace = spaces.size === 1 ? ([...spaces][0] ?? null) : null;

  const notices = run === undefined ? undefined : runNotices(store, run.record);
  // Judged over the whole run, not the arm in scope, as every other view of the run judges it.
  const everyTrial = spansArms ? observations : store.listObservations({ run: runRef }, readOptions);

  const arm =
    assessment.armId === undefined ? undefined : run?.record.arms.find((a) => a.armId === assessment.armId);
  const context: SideContext = {
    assessment: id,
    run: { identity: runIdentity, stored: run !== undefined },
    evaluator: assessment.evaluator,
    scorerAttribution: assessment.evaluator.scorerCommit,
    expectationVersion: assessment.expectationVersion,
    settings: assessment.settings,
  };

  const report: SideReport = {
    assessment: {
      id,
      identity: entry.identity,
      suite: assessment.suite,
      label: assessment.label,
      supersedes: assessment.supersedes ?? null,
      versions: entry.versions.length,
      conflict: entry.conflict,
    },
    run: {
      id: run?.id ?? null,
      identity: runIdentity,
      suite: assessment.suite,
      key: assessment.run,
      versions: run?.versions.length ?? 0,
      conflict: run?.conflict ?? false,
      completion: run?.record.completion ?? null,
      configuration: run?.record.configuration ?? null,
      sourceState: run?.record.sourceState ?? null,
      dataset: run?.record.dataset ?? null,
      scenarioDigestCovers: run?.record.scenarioDigestCovers ?? null,
      warnings: notices?.warnings ?? [],
    },
    arm:
      assessment.armId === undefined
        ? null
        : {
            armId: assessment.armId,
            label: arm?.label ?? null,
            configuration: arm?.configuration ?? {
              state: "missing",
              reason: run === undefined ? "the run's record is not stored" : "the run lists no such arm",
            },
          },
    evaluator: assessment.evaluator,
    scorerAttribution: assessment.evaluator.scorerCommit,
    expectationVersion: assessment.expectationVersion,
    settings: assessment.settings,
    execution: {
      origin: originOf(scoped),
      outcomes: coverage.units.observed,
      calls: summarizeCalls(scoped.flatMap((o) => o.calls)),
      callsRecorded: areCallsRecorded(assessment.run, notices?.declaresNoCalls ?? false, everyTrial),
    },
    coverage,
  };

  return {
    side,
    entry,
    assessment,
    run,
    runIdentity,
    units,
    unresolved,
    keySpace,
    perCase: coverage.perCase === "available",
    context,
    report,
  };
}
