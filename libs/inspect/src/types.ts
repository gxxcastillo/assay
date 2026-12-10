import type {
  ArtifactAvailability,
  AssessmentRecord,
  Evaluator,
  Json,
  Known,
  MembershipSummary,
  Metric,
  ObservationKey,
  OperationAttempt,
  Origin,
  RecordId,
  RecordKind,
  RunKey,
  RunRecord,
  Warning,
} from "@assay/records";
import type { KindCounts, RunStatus } from "@assay/store";

// The shapes the read side produces. They are plain JSON-compatible data: a command line prints them as
// text or as JSON without adding any rule of its own. "Absent" is always written out as `Known`
// `missing` with a reason or as `null` for a thing that does not exist yet, never as a blank.

/** What the calls of an observation, an arm, or a run add up to. Unknown stays unknown; it is never counted as zero. */
export interface CallTotals {
  readonly calls: number;
  readonly byOrigin: { readonly live: number; readonly mock: number; readonly replay: number };
  /** `unknown` calls were dispatched and their outcome was never recorded. */
  readonly byStatus: { readonly succeeded: number; readonly failed: number; readonly unknown: number };
  /** Sum of the billed costs that are known, to six decimals. Calls with unknown cost add nothing here and are counted below. */
  readonly billedUsd: number;
  readonly billedCalls: number;
  readonly notBilledCalls: number;
  readonly unknownCostCalls: number;
}

export interface OutcomeCounts {
  /** Distinct trials (observation identities); a conflicting second version is not another trial. */
  readonly trials: number;
  readonly completed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly interrupted: number;
}

export type OriginSummary = Origin | "mixed" | "none";

/**
 * How many trials reuse or replay a saved result (they derive from another observation, so each is
 * linked to its original and is not an independent repetition) and how many are independent.
 */
export interface LineageCounts {
  readonly derived: number;
  readonly independent: number;
}

export interface ArmReport {
  readonly armId: string;
  readonly label: string | null;
  readonly configuration: Known<Json>;
  /** Whether the arm is in the selection (all of them unless one was asked for). */
  readonly selected: boolean;
  readonly origin: OriginSummary;
  readonly outcomes: OutcomeCounts;
  readonly calls: CallTotals;
}

/** A trial that did not complete, with what the source recorded about why. */
export interface NonCompletion {
  readonly identity: string;
  readonly key: ObservationKey;
  readonly outcome: "failed" | "skipped" | "interrupted";
  readonly error: string | null;
  readonly callsWithoutOutcome: number;
}

/** One trial in the selection, named by the source's own identity. */
export interface TrialEntry {
  /** The stored version of the trial's observation, the id `assay export --observation` takes. */
  readonly id: RecordId<"observation">;
  /** The trial's identity key, the same string assessment members use. */
  readonly identity: string;
  readonly key: ObservationKey;
  readonly outcome: "completed" | "failed" | "skipped" | "interrupted";
  readonly origin: OriginSummary;
  readonly calls: number;
  readonly billedUsd: number;
  readonly unknownCostCalls: number;
  readonly outputs: number;
  /** How many of those outputs are artifacts whose Assay copy the user deleted. */
  readonly deletedOutputs: number;
  /** Whether more than one version of this trial is stored. */
  readonly conflict: boolean;
  /**
   * The observation this trial reuses or replays, or null for an independent one. A trial that
   * derives from another adds no repetition and no spend of its own: its calls are replayed or
   * mocked, never billed. `key` is the original's identity when it is stored.
   */
  readonly derivedFrom: { readonly id: RecordId<"observation">; readonly key: ObservationKey | null } | null;
}

/** One file of the evidence, as its artifact record names it, with what verifying it found. */
export interface EvidenceFile {
  readonly id: RecordId<"artifact">;
  readonly scope: string;
  readonly name: string;
  readonly locator: string;
  readonly size: number;
  readonly contentDigest: string;
  readonly custody: "captured" | "referenced";
  /**
   * The result of verifying now; `deleted` when the user deleted Assay's own copy (recorded in the
   * store, so shown whether or not verification ran); `not_checked` when verification was switched off.
   */
  readonly availability: ArtifactAvailability | "not_checked";
  readonly reason: string | null;
  /** Whether the file is not there to read as recorded: changed, missing, unverifiable or deleted. */
  readonly attention: boolean;
}

/** An output of one trial. */
export interface ArtifactEntry extends EvidenceFile {
  readonly evidence: "trial_output";
  /** The identity of the trial that holds it as an output, the same string assessment members use. */
  readonly observation: string;
  /** The exact stored version of that trial whose output it is. */
  readonly observationId: RecordId<"observation">;
  /** The trial's arm; null for a legacy source, which records none. */
  readonly armId: string | null;
  /** The scenario id, or a legacy source's case key. */
  readonly caseId: string;
  readonly repetition: number | null;
  readonly role: string;
}

/** A file the run's source declares for the run as a whole. It belongs to no trial, arm or score. */
export interface SharedArtifactEntry extends EvidenceFile {
  readonly evidence: "shared_run";
  /**
   * The name of the addition that brought the file, for a file that is an addition's own; its `name`
   * is then an encoded one and `locator` is the path. Absent for any other file.
   */
  readonly addition?: string;
}

/** A file the operation that made an assessment recorded reading, and not listed as anything else. */
export interface LinkedArtifactEntry extends EvidenceFile {
  readonly evidence: "assessment_linked";
}

export interface FileReport<E extends EvidenceFile> {
  readonly verified: boolean;
  readonly total: number;
  readonly counts: Readonly<Record<ArtifactAvailability | "not_checked", number>>;
  /** How many entries have `attention` set. */
  readonly attention: number;
  readonly entries: readonly E[];
}

/** Trial outputs. */
export type ArtifactsReport = FileReport<ArtifactEntry>;

export interface EvaluatorReport {
  readonly id: string;
  readonly revision: string;
  readonly kind: Evaluator["kind"];
  readonly scorerCommit: Known<string>;
  readonly model: string | null;
  readonly prompt: string | null;
}

export interface AssessmentReport {
  readonly id: RecordId<"assessment">;
  readonly identity: string;
  readonly suite: string;
  readonly run: RunKey;
  readonly armId: string | null;
  readonly label: string;
  readonly evaluator: EvaluatorReport;
  readonly expectationVersion: Known<string>;
  readonly membership: MembershipSummary;
  readonly members: AssessmentRecord["members"];
  readonly metrics: readonly Metric[];
  /** The population this one revises, by id and by label, or null for an original population. */
  readonly supersedes: { readonly id: RecordId<"assessment">; readonly label: string | null } | null;
  readonly conflict: boolean;
  readonly versions: number;
}

export interface ConflictVersion {
  readonly id: RecordId;
  readonly storedAt: string;
  /**
   * In a run report, whether this is the version reads use (the first stored unless another was
   * selected). In an assessment or observation report, whether it is a version that report shows.
   */
  readonly selected: boolean;
  /** The evidence fields in which the versions differ, with this version's values. */
  readonly fields: Readonly<Record<string, Json>>;
}

export interface ConflictReport {
  readonly kind: RecordKind;
  readonly identity: string;
  /** A readable name for the identity, such as `observation answers / alpha / A0-base / sc-01 / 0`. */
  readonly label: string;
  readonly differs: readonly string[];
  readonly versions: readonly ConflictVersion[];
}

export interface SourceReport {
  readonly id: RecordId<"source">;
  readonly system: string;
  readonly sourceId: string;
  readonly adapter: { readonly name: string; readonly version: string };
  readonly importedAt: string;
  /**
   * What Assay did to get these files, when it did more than read them: a delegated run (mode, how
   * the runner ended, the grounds the gate allowed it on, usage). Null for a plain import.
   */
  readonly operation: OperationAttempt | null;
}

export interface RunReport {
  readonly kind: "run";
  readonly project: string;
  /** The run record's id; null while the run is known only by its in-progress status. */
  readonly id: RecordId<"run"> | null;
  readonly identity: string;
  readonly suite: string;
  readonly key: RunKey;
  readonly status: RunStatus;
  /** The arm asked for, or null for all of them. */
  readonly selection: { readonly armId: string | null };
  readonly question: string | null;
  readonly startedAt: Known<string> | null;
  readonly completion: RunRecord["completion"] | null;
  readonly configuration: Known<Json> | null;
  readonly sourceState: RunRecord["sourceState"] | null;
  readonly dataset: RunRecord["dataset"] | null;
  readonly scenarioDigestCovers: RunRecord["scenarioDigestCovers"] | null;
  /** Project-defined notices that results are not evidence about the system. They belong wherever the results appear. */
  readonly warnings: readonly Warning[];
  /** The origin of the selected trials, derived from their calls. */
  readonly origin: OriginSummary;
  readonly arms: readonly ArmReport[];
  /** Over the selected trials. */
  readonly outcomes: OutcomeCounts;
  /** Over the selected trials. */
  readonly calls: CallTotals;
  /**
   * Whether the source records calls at all. A legacy run does not, and neither do research results
   * that warn `no_calls_recorded` unless a trial of the run holds calls from another source. When
   * false, the zero calls and zero cost are absent information, not a count; presenting them as
   * numbers would say the run was free. It is judged over the whole run and applies to every call
   * total of the run, those of its arms and trials included, and to the origins derived from calls.
   */
  readonly callsRecorded: boolean;
  /** Over the selected trials: how many derive from another observation and how many are independent. */
  readonly lineage: LineageCounts;
  /** Every selected trial with its identity, in the order stored. */
  readonly trials: readonly TrialEntry[];
  readonly failures: readonly NonCompletion[];
  /** The outputs of the selected trials. */
  readonly artifacts: ArtifactsReport;
  /** The run's own files, the same whichever arm is selected. */
  readonly sharedArtifacts: FileReport<SharedArtifactEntry>;
  readonly assessments: readonly AssessmentReport[];
  readonly conflicts: readonly ConflictReport[];
  /** Every physical place the run was read from, in the order first seen. */
  readonly locations: readonly string[];
  readonly source: SourceReport | null;
}

export interface AssessmentDetail {
  readonly kind: "assessment";
  readonly project: string;
  readonly assessment: AssessmentReport;
  /** The run the population belongs to, when its record is stored. */
  readonly run: { readonly id: RecordId<"run">; readonly warnings: readonly Warning[] } | null;
  readonly warnings: readonly Warning[];
  readonly conflicts: readonly ConflictReport[];
}

/** An assessment with the evidence behind it. */
export interface AssessmentEvidenceReport extends AssessmentDetail {
  /** The outputs of the exact trial versions its members' evaluations judged. */
  readonly artifacts: ArtifactsReport;
  /** The files of the run the population came from, as a whole. */
  readonly sharedArtifacts: FileReport<SharedArtifactEntry>;
  readonly linkedArtifacts: FileReport<LinkedArtifactEntry>;
}

/** One stored version of one trial, with its own outputs. */
export interface ObservationReport {
  readonly kind: "observation";
  readonly project: string;
  readonly id: RecordId<"observation">;
  readonly identity: string;
  readonly suite: string;
  readonly key: ObservationKey;
  readonly armId: string | null;
  readonly caseId: string;
  readonly repetition: number | null;
  readonly outcome: "completed" | "failed" | "skipped" | "interrupted";
  readonly error: string | null;
  /** The run version this trial version came with, when the run's record is stored. */
  readonly run: {
    readonly id: RecordId<"run">;
    readonly key: RunKey;
    readonly warnings: readonly Warning[];
  } | null;
  readonly warnings: readonly Warning[];
  /** Whether more than one version of this trial is stored. */
  readonly conflict: boolean;
  readonly versions: number;
  readonly artifacts: ArtifactsReport;
  readonly conflicts: readonly ConflictReport[];
}

export interface SourceListing {
  readonly id: RecordId<"source">;
  readonly system: string;
  readonly sourceId: string;
  readonly adapter: { readonly name: string; readonly version: string };
  readonly importedAt: string;
  readonly locations: readonly string[];
  readonly versions: number;
  readonly conflict: boolean;
}

export interface RunListing {
  readonly id: RecordId<"run"> | null;
  readonly identity: string;
  readonly suite: string;
  readonly key: RunKey;
  readonly status: RunStatus;
  readonly completion: RunRecord["completion"] | null;
  readonly startedAt: Known<string> | null;
  readonly origin: OriginSummary;
  readonly arms: readonly {
    readonly armId: string;
    readonly trials: number;
    readonly origin: OriginSummary;
  }[];
  readonly outcomes: OutcomeCounts;
  readonly calls: CallTotals;
  /** See `RunReport.callsRecorded`. */
  readonly callsRecorded: boolean;
  readonly assessments: number;
  /** Identities among the run, its trials, evaluations, and assessments that have more than one stored version. */
  readonly conflicts: number;
  readonly warnings: readonly Warning[];
}

export interface AssessmentListing {
  readonly id: RecordId<"assessment">;
  readonly run: RunKey;
  readonly suite: string;
  readonly armId: string | null;
  readonly label: string;
  readonly evaluator: EvaluatorReport;
  readonly membership: MembershipSummary;
  readonly supersedes: { readonly id: RecordId<"assessment">; readonly label: string | null } | null;
  readonly conflict: boolean;
  /** The warnings of the run these results come from. */
  readonly warnings: readonly Warning[];
}

export interface ProjectListing {
  readonly project: string;
  readonly counts: Readonly<Record<RecordKind, KindCounts>>;
  readonly sources: readonly SourceListing[];
  readonly runs: readonly RunListing[];
  readonly assessments: readonly AssessmentListing[];
}

export interface ImportSummary {
  readonly total: number;
  readonly stored: number;
  readonly unchanged: number;
  readonly conflicts: number;
  /** The store did not change at all: every record and every location was already known. */
  readonly noop: boolean;
  /** Every record was already stored, but the store changed: a new location (or attempt) was recorded. */
  readonly locationOnly: boolean;
  readonly byKind: readonly {
    readonly kind: RecordKind;
    readonly stored: number;
    readonly unchanged: number;
    readonly conflicts: number;
  }[];
  readonly conflictList: readonly {
    readonly kind: RecordKind;
    readonly identity: string;
    readonly label: string;
    readonly id: RecordId;
    readonly conflictsWith: readonly RecordId[];
  }[];
}
