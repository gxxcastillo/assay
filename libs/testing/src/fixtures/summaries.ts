import { createHash } from "node:crypto";
import { known, missing, recordId } from "@assay/records";
import type { AnyRecord, AssessmentRecord, Metric, RecordId, RunKey, RunRecord } from "@assay/records";

// Aggregate-only evidence, shaped like what an adapter emits for a source that keeps summaries and no
// per-case data: a run and an assessment per summary row, no observations, no members, an expected
// trial count that is missing, and a run warning that per-case data is unavailable. Everything here is
// invented; the shapes follow the real records of the two kinds of aggregate source Assay has met.

const digestHex = (seed: string): string => createHash("sha256").update(seed).digest("hex");

/** The context a comparison row states, with the field names its source uses. */
export interface ComparisonContext {
  readonly fixture_set_id: string;
  readonly revision: number;
  readonly manifest_digest: string;
  readonly prompt_version: string;
  readonly provider_id: string;
}

export const DEFAULT_CONTEXT: ComparisonContext = {
  fixture_set_id: "synthetic-fixtures",
  revision: 3,
  manifest_digest: digestHex("synthetic-manifest"),
  prompt_version: "prompt-v1",
  provider_id: "provider-a",
};

/** The metrics of a summary row, by name; null is a rate whose population was empty. */
export interface ComparisonMetrics {
  readonly keep_agreement_confident: number | null;
  readonly reject_capture_confident: number | null;
  readonly balanced_agreement_confident: number | null;
  readonly safe_deferral_rate: number | null;
  readonly over_keep_rate: number | null;
  readonly unsafe_rejection_count: number;
  readonly confident_keep: number;
}

export const DEFAULT_METRICS: ComparisonMetrics = {
  keep_agreement_confident: 0.9,
  reject_capture_confident: 0.8,
  balanced_agreement_confident: 0.85,
  safe_deferral_rate: 0.1,
  over_keep_rate: 0.05,
  unsafe_rejection_count: 0,
  confident_keep: 120,
};

const DECLARED = [
  ["keep_agreement_confident", "fraction", "higher_is_better", "rate"],
  ["reject_capture_confident", "fraction", "higher_is_better", "rate"],
  ["balanced_agreement_confident", "fraction", "higher_is_better", "rate"],
  ["safe_deferral_rate", "fraction", "lower_is_better", "rate"],
  ["over_keep_rate", "fraction", "lower_is_better", "rate"],
  ["unsafe_rejection_count", "count", "lower_is_better", "count"],
  ["confident_keep", "count", "not_directional", "count"],
] as const;

function metricsOf(values: ComparisonMetrics): Metric[] {
  return DECLARED.map(([name, unit, direction, aggregation]): Metric => {
    const value = values[name];
    return {
      name,
      unit: known(unit),
      direction,
      aggregation,
      value:
        value === null
          ? { state: "uncomputable", reason: `the source stored null for ${name}: its population was empty` }
          : { state: "computed", value },
    };
  });
}

export interface ComparisonRowOptions {
  /** The row's position in the source's store; with `recordedAt` it names the run. */
  readonly sequence: number;
  readonly recordedAt?: string;
  readonly context?: Partial<ComparisonContext>;
  readonly metrics?: Partial<ComparisonMetrics>;
  /** The source's own run id, which several rows can share when a comparison is repeated. */
  readonly sourceRunId?: string;
}

export interface SummaryRow {
  readonly records: AnyRecord[];
  readonly run: RunRecord;
  readonly assessment: RecordId<"assessment">;
}

/**
 * One row of an aggregate comparison store: suite `quality-eval`, a run named by sequence and time, one
 * assessment labelled `comparison` whose settings carry the context the row was measured in, and
 * metrics with directions (a rate the source stored as null is `uncomputable`).
 */
export function summaryComparisonRow(options: ComparisonRowOptions): SummaryRow {
  const recordedAt = options.recordedAt ?? `2030-06-0${options.sequence}T10:00:00Z`;
  const context: ComparisonContext = { ...DEFAULT_CONTEXT, ...options.context };
  const key: RunKey = { scheme: "native", runId: `${options.sequence}@${recordedAt}` };
  const why = "the comparison store does not record this";
  const run: RunRecord = {
    kind: "run",
    schemaVersion: 1,
    project: "demo",
    suite: "quality-eval",
    key,
    startedAt: known(recordedAt),
    completion: known("completed"),
    configuration: known({
      candidate: { prompt_version: context.prompt_version, provider_id: context.provider_id },
      pho_run: { run_id: options.sourceRunId ?? `run-${options.sequence}`, status: "completed" },
    }),
    arms: [],
    sourceState: { commit: missing(why), dirty: missing(why), changedPaths: missing(why) },
    dataset: known({ id: context.fixture_set_id, digest: `sha256:${context.manifest_digest}` }),
    scenarioDigestCovers: missing(
      "the store has no per-case scenario digests; its manifest digest covers the photo set only",
    ),
    warnings: [
      {
        code: "per_case_data_unavailable",
        message: "the store keeps aggregate counts and rates only; per-case results are not retained",
      },
    ],
  };
  const assessment: AssessmentRecord = {
    kind: "assessment",
    schemaVersion: 1,
    project: "demo",
    suite: "quality-eval",
    run: key,
    label: "comparison",
    evaluator: {
      id: "synthetic compare",
      revision: "1",
      kind: "deterministic",
      scorerCommit: missing("the store does not record the code revision that computed a comparison"),
    },
    expectationVersion: known(
      `${context.fixture_set_id}@${context.revision}+manifest:${context.manifest_digest}`,
    ),
    settings: {
      context: { ...context },
      recorded_at: recordedAt,
      digests: {
        manifest_digest: { covers: ["input"], meaning: "the fixture's photo set by content hash" },
        revision: {
          covers: ["expectation"],
          digest: false,
          meaning: "a frozen expectations revision number",
        },
      },
      per_case: "unavailable",
    },
    expectedTrials: missing("per-case results are not retained, so per-case overlap is unavailable"),
    members: [],
    metrics: metricsOf({ ...DEFAULT_METRICS, ...options.metrics }),
  };
  return { records: [run, assessment], run, assessment: recordId(assessment) };
}

export interface LockedEvaluationOptions {
  readonly id?: string;
  /** Values of the locked evaluation's metrics, by name. */
  readonly candidate?: Partial<LockedMetrics>;
  readonly baseline?: Partial<LockedMetrics>;
}

export interface LockedMetrics {
  readonly event_macro_exact_recovery: number | null;
  readonly pairwise_false_link_rate: number | null;
  readonly newly_damaged_set_count: number;
  readonly matched_event_count: number;
}

export interface LockedEvaluation {
  readonly records: AnyRecord[];
  readonly run: RunRecord;
  readonly candidate: RecordId<"assessment">;
  readonly baseline: RecordId<"assessment">;
}

const LOCKED_DECLARED = [
  ["event_macro_exact_recovery", "fraction", "higher_is_better", "mean"],
  ["pairwise_false_link_rate", "fraction", "lower_is_better", "rate"],
  ["newly_damaged_set_count", "count", "lower_is_better", "count"],
  ["matched_event_count", "count", "not_directional", "count"],
] as const;

const PROTOCOL = {
  kind: "locked_evaluation",
  generic_rescore: "refused",
  refusal_reason:
    "held-out truth was opened once with one frozen rule; a generic rescore would be a further look at it",
};

/**
 * A locked evaluation: one run with two arms (`candidate` and `set-v1`), no dataset, a protocol that
 * refuses a generic rescore stated in each assessment's `settings.protocol` and as a run warning, and
 * aggregate metrics only. The protocol and the warning are shaped as Pho's adapter writes them
 * (`settings.protocol.{kind, generic_rescore, refusal_reason}`; the warning `locked_evaluation_protocol`
 * with `details.generic_rescore`), so a rescore of it is refused with the stated reason.
 */
export function lockedEvaluation(options: LockedEvaluationOptions = {}): LockedEvaluation {
  const key: RunKey = {
    scheme: "native",
    runId: options.id ?? "locked-eval/rule-a+rule-b/revision-2/events-0001",
  };
  const why = "the locked-evaluation results do not record this";
  const run: RunRecord = {
    kind: "run",
    schemaVersion: 1,
    project: "demo",
    suite: "locked-evaluation",
    key,
    startedAt: missing(why),
    completion: known("completed"),
    configuration: known({ protocol: PROTOCOL }),
    arms: [
      { armId: "candidate", label: "refined structure", configuration: known({ rule: "frozen" }) },
      {
        armId: "set-v1",
        label: "set-v1 structure, unrefined",
        configuration: known({ sets_algorithm: "set-v1" }),
      },
    ],
    sourceState: { commit: missing(why), dirty: missing(why), changedPaths: missing(why) },
    dataset: missing("the results name no fixture set or manifest digest"),
    scenarioDigestCovers: missing("the results have no per-case scenario digests"),
    warnings: [
      {
        code: "locked_evaluation_protocol",
        message: PROTOCOL.refusal_reason,
        details: { generic_rescore: "refused", protocol: "locked_evaluation" },
      },
      { code: "per_case_data_unavailable", message: "the results keep aggregate results only" },
    ],
  };
  const assessmentOf = (
    armId: string,
    values: Partial<LockedMetrics>,
    defaults: LockedMetrics,
  ): AssessmentRecord => {
    const merged = { ...defaults, ...values };
    return {
      kind: "assessment",
      schemaVersion: 1,
      project: "demo",
      suite: "locked-evaluation",
      run: key,
      armId,
      label: "locked evaluation",
      evaluator: {
        id: "synthetic set report",
        revision: "unversioned",
        kind: "deterministic",
        scorerCommit: missing("the results do not record the code revision that scored them"),
      },
      expectationVersion: known("set-expectations@2"),
      settings: { protocol: PROTOCOL, per_case: "unavailable" },
      expectedTrials: missing("per-case results are not retained"),
      members: [],
      metrics: LOCKED_DECLARED.map(([name, unit, direction, aggregation]): Metric => {
        const value = merged[name];
        return {
          name,
          unit: known(unit),
          direction,
          aggregation,
          value:
            value === null
              ? { state: "uncomputable", reason: `the results state null for ${name}` }
              : { state: "computed", value },
        };
      }),
    };
  };
  const candidate = assessmentOf("candidate", options.candidate ?? {}, {
    event_macro_exact_recovery: 0.8,
    pairwise_false_link_rate: 0.02,
    newly_damaged_set_count: 1,
    matched_event_count: 40,
  });
  const baseline = assessmentOf("set-v1", options.baseline ?? {}, {
    event_macro_exact_recovery: 0.7,
    pairwise_false_link_rate: 0.03,
    newly_damaged_set_count: 0,
    matched_event_count: 40,
  });
  return {
    records: [run, candidate, baseline],
    run,
    candidate: recordId(candidate),
    baseline: recordId(baseline),
  };
}
