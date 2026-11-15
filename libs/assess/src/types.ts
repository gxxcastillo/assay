import type { EvaluatorReference } from "@assay/adapter-contract";
import type { AnyRecord, Json, ReassessmentAttempt, RecordId } from "@assay/records";
import type { ImportReport } from "@assay/store";

/** What a caller may say about spending. Absent counts as not authorized. */
export interface SpendAuthorization {
  readonly authorized: boolean;
  /** The project's cap in USD, passed to a spending adapter that honors it and recorded on the attempt. */
  readonly capUsd?: number;
}

interface CommonRequest {
  /** The assessment whose population is reassessed; it stays as it is. */
  readonly assessment: RecordId<"assessment">;
  /** The new assessment's label (part of its identity). */
  readonly label: string;
  /** When the assessment is made (ISO 8601 with a time zone); Assay reads no clock. */
  readonly assessedAt: string;
  readonly evaluator: EvaluatorReference;
  /** Settings for the scorer and the record; default `{}`. */
  readonly settings?: Json;
  readonly spend?: SpendAuthorization;
  /**
   * Hosted destinations to treat as opted into for this call, by name, in addition to those enabled
   * in the store (`store.enableDestination`), which are always honored. Default none; the command
   * line passes none, so there an opt-in is the store's alone.
   */
  readonly optedInDestinations?: readonly string[];
}

export type RescoreRequest = CommonRequest;

export interface RecordAssessmentRequest extends CommonRequest {
  /** Records computed elsewhere: the new assessment's evaluations and the assessment. */
  readonly records: readonly AnyRecord[];
}

export interface AssessmentOutcome {
  /** The new assessment's record id. */
  readonly assessment: RecordId<"assessment">;
  readonly basis: RecordId<"assessment">;
  /** The attempt record the evaluations and the assessment link to. */
  readonly attempt: RecordId<"source">;
  readonly operation: ReassessmentAttempt;
  readonly evaluations: number;
  /** What the store did with the batch. Anything but `stored` and `unchanged` is a conflict to report. */
  readonly report: ImportReport;
}
