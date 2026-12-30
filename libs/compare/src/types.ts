import type {
  Evaluator,
  Json,
  Known,
  Metric,
  ObservationKey,
  RecordId,
  RunKey,
  RunRecord,
  Warning,
} from "@assay/records";
import type { CallTotals, OriginSummary, OutcomeCounts } from "@assay/inspect";
import type { Selection } from "@assay/store";

// The shapes `compare` produces and the policy hook it accepts. A report is plain JSON-compatible data
// with a deterministic order (cases by case key, criteria and metrics by name, evidence by trial), so a
// command line prints it as text or as JSON without adding a rule of its own. Nothing in a report is a
// clock reading, a path, or a generated id: the same records and the same policy give the same report.
// "Absent" is written out (`Known` `missing` with a reason, `null`, or an `unavailable` state), never left
// blank.

export const REPORT_VERSION = 1;

export type Side = "baseline" | "candidate";

// ---------------------------------------------------------------------------------------------
// Coverage vocabulary
// ---------------------------------------------------------------------------------------------

/**
 * The states a unit, a criterion result, or a metric can be in when coverage is counted. A count of
 * one state never stands in for another, and none of them is zero.
 */
export const COVERAGE_STATES = [
  "judged",
  "missing",
  "inapplicable",
  "failed",
  "unevaluated",
  "pending_review",
  "uncomputable",
  "unavailable",
] as const;
export type CoverageState = (typeof COVERAGE_STATES)[number];

/** What each coverage state means in a report; the same text a command line can print as a legend. */
export const COVERAGE_STATE_MEANINGS: Readonly<Record<CoverageState, string>> = {
  judged:
    "a criterion was evaluated and has a verdict: passed or not met. A verdict of not met is a result, not a coverage gap",
  missing:
    "a result the population should hold is absent: a criterion that other evaluations of the same side record but this one does not, or a criterion the other side records and this side does not",
  inapplicable: "the criterion was recorded as not applying to this unit",
  failed:
    "an attempt was made and produced no result: an observation that failed or was interrupted (units), or an evaluation of a criterion that errored (criteria). Never a verdict of not met",
  unevaluated:
    "the criterion is recorded as not yet evaluated, typically because it waits on a judgment from a person or a model",
  pending_review:
    "an assessed unit that still holds at least one unevaluated criterion; counted per unit, where unevaluated is counted per criterion result",
  uncomputable:
    "a metric the source records as not computable (its population was empty, for example). It is not zero and no delta is computed from it",
  unavailable:
    "the source retains no data of this kind (for example per-case results in an aggregate-only source). A stated limit of the evidence, not an error and not zero",
};

/** Counts of criterion results by coverage state, over some set of evaluations. */
export interface CriterionTally {
  readonly passed: number;
  /** A verdict that the criterion was not met (the record's `failed` state). */
  readonly notMet: number;
  /** The evaluation of the criterion errored (the record's `error` state). */
  readonly failed: number;
  readonly unevaluated: number;
  readonly inapplicable: number;
  readonly missing: number;
}

export interface CriterionCoverage {
  readonly criterion: string;
  /** How many evaluations the tally covers; the tally sums to this. */
  readonly evaluations: number;
  readonly tally: CriterionTally;
}

export interface UnitCoverage {
  /** How many trials the population could cover, the denominator for unassessed. */
  readonly expected: Known<number>;
  /** Trials the run holds (for the arm, when the assessment names one). One per identity. */
  readonly observed: OutcomeCounts;
  /** Members of the population. */
  readonly assessed: number;
  /** `expected` minus `assessed`; null when the expectation is not known. */
  readonly unassessed: number | null;
  /** Observed trials that are not members. */
  readonly observedUnassessed: number;
  /** Trials expected but never observed; null when the expectation is not known. */
  readonly notObserved: number | null;
  /** Observations that reuse or replay another observation: they add no independent repetition. */
  readonly reused: number;
  /** Members whose observation or evaluation could not be read from the store. */
  readonly unresolved: number;
}

export type ReviewStatus =
  /** Nothing is unevaluated and nothing was amended: there was nothing to review. */
  | "not_needed"
  /** Units are pending and none was amended. */
  | "pending"
  /** Some units were amended and some are still pending. */
  | "partial"
  /** Units were amended and none is pending. */
  | "complete";

export interface ReviewCoverage {
  readonly status: ReviewStatus;
  /** Units holding at least one unevaluated criterion. */
  readonly pendingReview: number;
  readonly original: number;
  readonly amended: number;
  readonly carriedForward: number;
}

export interface MetricCoverage {
  readonly computed: number;
  readonly uncomputable: number;
  readonly uncomputableNames: readonly string[];
}

export interface CoverageReport {
  /** `unavailable` when the source retains no per-case data (no members and no observations). */
  readonly perCase: "available" | "unavailable";
  readonly units: UnitCoverage;
  readonly criteria: {
    /** Over every member evaluation, replayed ones included. */
    readonly total: CriterionTally;
    readonly byCriterion: readonly CriterionCoverage[];
  };
  readonly review: ReviewCoverage;
  readonly metrics: MetricCoverage;
}

// ---------------------------------------------------------------------------------------------
// The two sides
// ---------------------------------------------------------------------------------------------

export interface AssessmentSide {
  readonly id: RecordId<"assessment">;
  readonly identity: string;
  readonly suite: string;
  readonly label: string;
  readonly supersedes: RecordId<"assessment"> | null;
  /** How many versions of this assessment's identity are stored. */
  readonly versions: number;
  readonly conflict: boolean;
}

export interface RunSide {
  /** The run version read; null when the run's record is not stored. */
  readonly id: RecordId<"run"> | null;
  readonly identity: string;
  readonly suite: string;
  readonly key: RunKey;
  readonly versions: number;
  readonly conflict: boolean;
  readonly completion: RunRecord["completion"] | null;
  readonly configuration: Known<Json> | null;
  readonly sourceState: RunRecord["sourceState"] | null;
  readonly dataset: RunRecord["dataset"] | null;
  readonly scenarioDigestCovers: RunRecord["scenarioDigestCovers"] | null;
  readonly warnings: readonly Warning[];
}

export interface ArmSide {
  readonly armId: string;
  readonly label: string | null;
  readonly configuration: Known<Json>;
}

export interface SideReport {
  readonly assessment: AssessmentSide;
  readonly run: RunSide;
  /** The arm the assessment names; null for an assessment of a whole run. */
  readonly arm: ArmSide | null;
  readonly evaluator: Evaluator;
  /** The code revision attributed to the scorer, as the adapter supplied it (the run's commit), or missing. */
  readonly scorerAttribution: Known<string>;
  readonly expectationVersion: Known<string>;
  readonly settings: Json;
  /** What the run's trials (for the arm) did and cost; one per identity, replays and conflicting versions add nothing. */
  readonly execution: {
    readonly origin: OriginSummary;
    readonly outcomes: OutcomeCounts;
    readonly calls: CallTotals;
    /**
     * False when the run's calls are unknown, by the rule `show` and `list` use: `calls` and `origin`
     * then say nothing, and are not zeros.
     */
    readonly callsRecorded: boolean;
  };
  readonly coverage: CoverageReport;
}

// ---------------------------------------------------------------------------------------------
// Alignment and cases
// ---------------------------------------------------------------------------------------------

/**
 * How a case key present on both sides lines up, or that it is on one side only.
 *
 * - `matched`: same case key and the same scenario digest on both sides.
 * - `changed_input`: same case key, different digests, and the adapter's declaration says the digest
 *   covers input only, so the input changed.
 * - `changed_identity`: same case key, different digests, but what the digest covers cannot say which
 *   part changed: the scenario identity changed and input equivalence is unknown.
 * - `same_id`: same case key, but a digest is not known on one or both sides, or a side's own
 *   repetitions disagree: only the id matches; it is not evidence of the same input.
 * - `unmatched_baseline` / `unmatched_candidate`: the case key is on that side only.
 */
export const ALIGNMENTS = [
  "matched",
  "changed_input",
  "changed_identity",
  "same_id",
  "unmatched_baseline",
  "unmatched_candidate",
] as const;
export type Alignment = (typeof ALIGNMENTS)[number];

/** Whether the two sides' inputs for a case are known to be the same, known to differ, or not known. */
export type InputEquivalence = "established" | "changed" | "unknown";

/**
 * What one side holds for a case.
 *
 * - `assessed`: at least one independent, completed observation is a member of the population.
 * - `reused_only`: the only assessed observations reuse or replay another; there is no independent one.
 * - `failed`: no assessed independent observation completed, and an observation failed or was interrupted.
 * - `skipped`: no observation completed and none failed, and one was skipped.
 * - `unassessed`: observations exist but none is a member of the population.
 */
export type CaseSideStatus = "assessed" | "reused_only" | "failed" | "skipped" | "unassessed";

/** A pointer from a case to the records behind it, so a caller can follow it into the store. */
export interface EvidenceLink {
  /** The identity key of the trial. */
  readonly trial: string;
  readonly key: ObservationKey;
  /** The observation version this comparison read. */
  readonly observation: RecordId<"observation">;
  readonly outcome: "completed" | "failed" | "skipped" | "interrupted";
  readonly origin: OriginSummary;
  /** False for a reused or replayed observation, which adds no independent repetition. */
  readonly independent: boolean;
  readonly derivedFrom: RecordId<"observation"> | null;
  /** The evaluation the population holds for this trial; null when the trial is not a member. */
  readonly evaluation: RecordId<"evaluation"> | null;
  readonly basis: "original" | "amended" | "carried_forward" | null;
  /**
   * The observation version the evaluation judged. Equal to `observation` unless a different stored
   * version of the trial than the one this comparison read was judged.
   */
  readonly judgedObservation: RecordId<"observation"> | null;
  /** Whether more than one version of the trial is stored. */
  readonly conflict: boolean;
}

export interface CaseSide {
  readonly status: CaseSideStatus;
  readonly digest:
    | { readonly state: "known"; readonly digest: string }
    | { readonly state: "unknown"; readonly reason: string }
    | { readonly state: "inconsistent"; readonly digests: readonly string[] };
  readonly repetitions: {
    /** Observations the side holds for this case. */
    readonly observed: number;
    /** Observations that are members of the population, independent, and completed: the ones tallies count. */
    readonly assessed: number;
    readonly reused: number;
    readonly failed: number;
  };
  /** The distinct expectation digests of the member evaluations, or why they cannot be listed. */
  readonly expectations:
    | { readonly state: "known"; readonly digests: readonly string[] }
    | { readonly state: "unknown"; readonly reason: string };
  readonly evidence: readonly EvidenceLink[];
}

export type Label = "improved" | "regressed" | "unchanged";

/** One criterion on a case, with both sides' tallies over their independent assessed observations. */
export interface CriterionChange {
  readonly criterion: string;
  readonly baseline: CriterionTally;
  readonly candidate: CriterionTally;
  /** Whether the tallies differ. A statement of counts, not a judgment of quality. */
  readonly changed: boolean;
  /**
   * Whether the criterion is inapplicable in every independent assessed repetition on both sides, and
   * holds no other result (no verdict, error, unevaluated, or missing) on either. Nothing was expected
   * of it, so it is no gap: it carries no label and does not withhold the case's label. A criterion
   * inapplicable on one side only, or in some repetitions only, is not this: it is withheld.
   */
  readonly inapplicableOnBothSides: boolean;
  /** Set only when a policy judged it and the case was comparable; otherwise null. */
  readonly label: Label | null;
  /** Why no label was given, when a policy exists but did not or could not label it. */
  readonly labelWithheld: string | null;
  /** The observation and evaluation versions whose results make up each tally. */
  readonly evidence: {
    readonly baseline: readonly CriterionEvidence[];
    readonly candidate: readonly CriterionEvidence[];
  };
}

export interface CriterionEvidence {
  readonly observation: RecordId<"observation">;
  readonly evaluation: RecordId<"evaluation">;
  readonly result: "passed" | "failed" | "not_evaluated" | "inapplicable" | "error" | "missing";
}

export interface CaseEntry {
  /** The case key: a native scenario id (arm-qualified when the assessment spans arms) or a legacy case key. */
  readonly caseKey: string;
  readonly alignment: Alignment;
  readonly inputEquivalence: InputEquivalence;
  /** Whether both sides' member evaluations were made against the same expectation digests. */
  readonly expectations: "same" | "differs" | "unknown";
  readonly baseline: CaseSide | null;
  readonly candidate: CaseSide | null;
  /** For a case on both sides: whether both were assessed, and if not, why. */
  readonly pairCoverage: "both_assessed" | "failed" | "unassessed" | null;
  /** Whether the two sides' independent assessed repetition counts differ. */
  readonly repetitionsDiffer: boolean;
  /** Criteria of the case (those either side records), for a case both sides assessed; empty otherwise. */
  readonly criteria: readonly CriterionChange[];
  /** Whether the case differs in alignment, expectations, status, or any criterion tally. */
  readonly changed: boolean;
  /** Present only when a policy labelled criteria of this case; null otherwise. See `labelBasis`. */
  readonly label: Label | "mixed" | null;
  readonly labelBasis: {
    readonly labelled: number;
    /** Criteria that could have been labelled and were not. Each one withholds the case's label. */
    readonly withheld: number;
    /** Criteria inapplicable on both sides: unlabelled by design, and not a gap. */
    readonly inapplicable: number;
  } | null;
  /** Why no label was given at all, when a policy exists; null otherwise. */
  readonly labelWithheld: string | null;
}

export interface AlignmentCounts {
  readonly state: "available";
  /** How repetitions contribute to every count here. */
  readonly repetitionRule: string;
  readonly cases: {
    readonly baseline: number;
    readonly candidate: number;
    /** The denominator: distinct case keys on either side. */
    readonly union: number;
    /** Case keys on both sides, however their digests compare. */
    readonly shared: number;
  };
  readonly matched: number;
  readonly changedInput: number;
  readonly changedIdentity: number;
  readonly sameId: number;
  readonly unmatchedBaseline: number;
  readonly unmatchedCandidate: number;
  /** Over the shared cases: the denominator is `cases.shared`. */
  readonly pairs: {
    readonly bothAssessed: number;
    readonly failed: number;
    readonly unassessed: number;
  };
  /** Shared cases whose alignment, expectations, status, or any criterion tally differs between the sides. */
  readonly changedCases: number;
  /** For each criterion, which side passed it on each shared case; ordered by name. */
  readonly criteria: readonly CriterionOverlap[];
}

/**
 * One criterion over the shared cases: the five counts add up to `cases.shared`. Counts of verdicts, not
 * a judgment of quality, and given even when the pair is flagged incomparable: only per-case reasons leave
 * a case out.
 */
export interface CriterionOverlap {
  readonly criterion: string;
  readonly passedBoth: number;
  readonly passedBaselineOnly: number;
  readonly passedCandidateOnly: number;
  readonly passedNeither: number;
  /**
   * Cases that are not like for like (input or expectations not shown to be the same, not completely
   * assessed, repetition counts differ, evidence not intact), and cases where a side's repetitions are not
   * all passed or all not met.
   */
  readonly notCounted: number;
}

export interface AlignmentUnavailable {
  readonly state: "unavailable";
  readonly reason: string;
}

export type AlignmentSection = AlignmentCounts | AlignmentUnavailable;

// ---------------------------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------------------------

export type MetricValueState =
  | { readonly state: "computed"; readonly value: number }
  | { readonly state: "uncomputable"; readonly reason: string }
  | { readonly state: "absent" };

export interface MetricComparison {
  readonly name: string;
  /** `compared`: both sides computed and the definitions agree, so a delta is given. */
  readonly state: "compared" | "withheld";
  /** Why a delta is not given, when `state` is `withheld` or a side is not computed. */
  readonly reason: string | null;
  readonly baseline: MetricValueState;
  readonly candidate: MetricValueState;
  /** Candidate minus baseline; null unless both sides are computed and compared. */
  readonly delta: number | null;
  readonly definition: {
    readonly baseline: Pick<Metric, "unit" | "direction" | "aggregation"> | null;
    readonly candidate: Pick<Metric, "unit" | "direction" | "aggregation"> | null;
  };
  /** The direction the policy gave; null without a policy. The record's own direction is shown in `definition`. */
  readonly direction: PolicyDirection | null;
  readonly label: Label | null;
  readonly labelWithheld: string | null;
}

// ---------------------------------------------------------------------------------------------
// Comparability
// ---------------------------------------------------------------------------------------------

/**
 * - `incomparable`: the sides were produced under different rules or contexts, so counts and deltas
 *   should not be read as like for like.
 * - `incomplete`: evidence the comparison depends on is absent, unfinished, or unsettled.
 * - `note`: information a reader needs that is not by itself a reason to distrust the comparison.
 */
export type FlagSeverity = "incomparable" | "incomplete" | "note";

export const FLAG_CODES = [
  "same_assessment",
  "suite_differs",
  "case_keys_differ",
  "per_case_data_unavailable",
  "run_not_stored",
  "dataset_differs",
  "dataset_unknown",
  "context_differs",
  "context_unstated",
  "protocol_differs",
  "expectation_version_differs",
  "expectation_version_unknown",
  "expectations_differ",
  "evaluator_differs",
  "scorer_differs",
  "scorer_attribution_unknown",
  "review_coverage_differs",
  "pending_review",
  "units_unassessed",
  "units_failed",
  "uncomputable_metrics",
  "metric_directions_differ",
  "changed_identity_unclassified",
  "same_id_only",
  "repetitions_differ",
  "configuration_differs",
  "conflicting_versions",
  "evaluation_of_other_version",
  "evidence_deleted",
  "unresolved_members",
  "member_out_of_scope",
  "scenario_digest_inconsistent",
  "replay_lineage",
  "run_warning",
] as const;
export type FlagCode = (typeof FLAG_CODES)[number];

export interface Flag {
  readonly code: FlagCode;
  readonly severity: FlagSeverity;
  /** Which side the flag is about; `both` for a difference between them. */
  readonly side: Side | "both";
  readonly message: string;
  readonly details?: Json;
}

export interface Comparability {
  /** `incomparable` if any flag is, else `incomplete` if any flag is, else `clear`. Notes do not count. */
  readonly status: "clear" | "incomplete" | "incomparable";
  readonly flags: readonly Flag[];
}

// ---------------------------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------------------------

export type PolicyDirection = "higher_is_better" | "lower_is_better" | "not_directional";

/** Names a policy in a report so the report stays interpretable later. */
export interface PolicyIdentity {
  readonly id: string;
  readonly version: string;
  readonly settings: Json | null;
}

/** What a policy says about a comparison it is asked to accept or a judgment it is asked to make. */
export type Acceptance =
  | { readonly accepted: true; readonly reason: string }
  | { readonly accepted: false; readonly reason: string };

export type ScorerDifferenceKind =
  | "evaluator_id"
  | "evaluator_revision"
  | "evaluator_kind"
  | "model"
  | "prompt"
  /** Both sides attribute a scorer code revision and they differ. */
  | "scorer_commit"
  /** A scorer code revision is missing on a side, so the scorers cannot be said to be the same. */
  | "scorer_attribution_unknown";

/** The run a side's assessment belongs to, as far as a policy may need to know it. */
export interface SideRun {
  /** The run's logical identity (project, suite, and key): the same string for every assessment of one run, stored or not. */
  readonly identity: string;
  /** Whether the run's record is in the store. A run that is not stored is never the same run as another. */
  readonly stored: boolean;
}

export interface SideContext {
  readonly assessment: RecordId<"assessment">;
  readonly run: SideRun;
  readonly evaluator: Evaluator;
  readonly scorerAttribution: Known<string>;
  readonly expectationVersion: Known<string>;
  readonly settings: Json;
}

export interface ScorerDifference {
  readonly differences: readonly ScorerDifferenceKind[];
  readonly baseline: SideContext;
  readonly candidate: SideContext;
  /** Whether both sides are assessments of one stored run (see `MetricContext.sameRun`). */
  readonly sameRun: boolean;
}

export interface MetricContext {
  readonly name: string;
  readonly baseline: Metric;
  readonly candidate: Metric;
  readonly delta: number;
  readonly baselineSide: SideContext;
  readonly candidateSide: SideContext;
  /**
   * Whether both sides are assessments of one stored run, the same version of it read on both sides,
   * whether of one arm or of different arms. Never true when the run is not stored, even if both sides
   * name the same run.
   */
  readonly sameRun: boolean;
}

export type MetricJudgement =
  { readonly direction: PolicyDirection } | { readonly comparable: false; readonly reason: string };

export interface CriterionContext {
  readonly caseKey: string;
  readonly criterion: string;
  readonly baseline: CriterionTally;
  readonly candidate: CriterionTally;
  readonly baselineSide: SideContext;
  readonly candidateSide: SideContext;
  /** Whether both sides are assessments of one stored run (see `MetricContext.sameRun`). */
  readonly sameRun: boolean;
}

export type CriterionJudgement =
  { readonly label: Label } | { readonly comparable: false; readonly reason: string };

/**
 * A project's rules for reading a comparison, supplied by the caller (or the project's integration).
 * Every method is optional; a method that is absent states nothing, and nothing is labelled by it.
 *
 * Assay calls a method only when the evidence needed to use its answer is established: for
 * `criterion`, the same input on both sides, both sides assessed, the same expectations, and
 * comparable scorers (or acceptance by `acceptScorerDifference`). Assay computes no statistics; the
 * policy decides what a change means and Assay applies the answer to counts it already has.
 */
export interface ComparisonPolicy {
  readonly id: string;
  readonly version: string;
  readonly settings?: Json;
  /**
   * Called when the two sides' scorer attribution or evaluator identity differs or is unknown. Without
   * an acceptance, the report states that a difference may reflect the scorer change and makes no
   * system-change claim from it, and no label is given. Accepting is the policy's explicit statement
   * that the sides can be read side by side anyway (a scorer revision that is known not to matter,
   * both sides rescored under the same rules); the acceptance and its reason are reported.
   */
  readonly acceptScorerDifference?: (difference: ScorerDifference) => Acceptance;
  /** The direction of improvement for an aggregate metric, or why it cannot be compared. */
  readonly metric?: (context: MetricContext) => MetricJudgement;
  /** The label for a criterion's change on a case, or why it cannot be compared. */
  readonly criterion?: (context: CriterionContext) => CriterionJudgement;
}

export interface LabelStatus {
  /**
   * - `no_policy`: none was supplied; nothing is labelled.
   * - `withheld`: a policy was supplied but nothing can be labelled (see `reasons`).
   * - `available`: a policy was supplied; labels are given where the evidence allows, and each
   *   unlabelled item states why.
   */
  readonly state: "no_policy" | "withheld" | "available";
  readonly policy: PolicyIdentity | null;
  readonly reasons: readonly string[];
  /** The policy's acceptance of a scorer difference, when it was asked. */
  readonly scorerDifference: (Acceptance & { readonly differences: readonly ScorerDifferenceKind[] }) | null;
}

// ---------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------

export interface ComparisonReport {
  readonly kind: "comparison";
  readonly reportVersion: typeof REPORT_VERSION;
  readonly project: string;
  readonly baseline: SideReport;
  readonly candidate: SideReport;
  /** The policy's identity, or null for "no policy". */
  readonly policy: PolicyIdentity | null;
  readonly comparability: Comparability;
  readonly alignment: AlignmentSection;
  /** Every case key on either side, ordered by case key; empty when alignment is unavailable. */
  readonly cases: readonly CaseEntry[];
  readonly metrics: readonly MetricComparison[];
  readonly labels: LabelStatus;
}

export interface CompareOptions {
  /** The project's comparison policy. Without one, counts, deltas, overlap, and coverage only. */
  readonly policy?: ComparisonPolicy;
  /**
   * Reads a stored version other than the first-stored one, keyed by logical identity (the run's,
   * an observation's, an evaluation's). A conflicting version is flagged either way.
   */
  readonly select?: Selection;
}
