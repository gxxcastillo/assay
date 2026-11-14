// The reference source format ("refbench"): a small, invented directory layout that mirrors the
// structure of the evaluation sources Assay meets, without being any real project's format. The
// reference adapter reads it and the fixture builders write it.
//
// A run directory holds:
//
//   run.json                       the run header (JSON object)
//   trials.jsonl                   trial lifecycle log: several lines per trial; fold by trial `id`, last wins
//   calls.jsonl                    call event log: `intent` lines and `outcome` patches, joined by call `id`
//   evaluations.jsonl              one original evaluation per evaluated trial
//   evaluations.reviewed-<n>.jsonl amendments made by review round n (optional)
//   outputs/<arm>/<scenario>.<repetition>.txt   one output per completed trial (optional)
//   summary.json                   the source's own per-arm totals, for cross-checking
//
// A legacy run is a directory with only `results.json`: no header, no version, no calls.
//
// Trial and evaluation ids are generated and carry no meaning across runs; a trial is named by
// (runId, armId, scenarioId, repetition).

export const SOURCE_SYSTEM = "refbench";
export const FORMAT_VERSION = 1;
export const LEGACY_VERSION = "legacy";

export interface RunHeader {
  readonly formatVersion: number;
  readonly runId: string;
  /** The suite the run belongs to. */
  readonly task: string;
  readonly mode: "live" | "mock" | "replay";
  /**
   * A replay run only: where the runs it replays were, as the caller named them. The importer reads
   * them to name the earlier observation each replayed trial derives from.
   */
  readonly replayFrom?: readonly string[];
  /** Spend cap in USD. Live runs have one; mock and replay runs have none. */
  readonly capUsd?: number;
  readonly question?: string;
  readonly startedAt: string;
  /** Null or absent while the run is unfinished. */
  readonly endedAt?: string | null;
  readonly dataset?: { readonly id: string; readonly expectationVersion?: string };
  readonly repetitions: number;
  readonly arms: readonly { readonly id: string; readonly label?: string; readonly config?: unknown }[];
  /** Each scenario's digest, as a sha256: digest. */
  readonly scenarios: readonly { readonly id: string; readonly digest: string }[];
  /** Question-bank sign-off. A run with no reviewer is not evidence about the system. */
  readonly bankReview?: { readonly reviewedBy: string | null; readonly reviewedOn: string | null };
  readonly git?: {
    readonly commit: string;
    readonly dirty: boolean;
    readonly changedPaths: readonly string[];
  };
}

export interface TrialLine {
  readonly id: string;
  readonly armId: string;
  readonly scenarioId: string;
  readonly repetition: number;
  readonly state: "queued" | "running" | "completed" | "failed" | "skipped";
  readonly error?: string;
  readonly at: string;
}

export interface CallIntentLine {
  readonly type: "intent";
  readonly id: string;
  readonly trialId: string;
  readonly origin: "live" | "mock" | "replay";
  readonly requestHash: string;
  readonly status: "dispatching";
  readonly at: string;
}

export interface CallOutcomeLine {
  readonly type: "outcome";
  readonly id: string;
  readonly status: "succeeded" | "failed";
  /** Billed cost. Null or absent when the provider reported none. */
  readonly usd?: number | null;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly error?: string;
}

export interface EvaluationLine {
  readonly id: string;
  readonly trialId: string;
  readonly evaluator: { readonly id: string; readonly revision: number };
  readonly expectationHash?: string;
  readonly createdAt: string;
  readonly criteria: readonly {
    readonly id: string;
    readonly state: "pass" | "fail" | "not_evaluated" | "inapplicable" | "error";
  }[];
  readonly metrics: {
    readonly gatesPassed: number;
    readonly gatesTotal: number;
    readonly pendingReview: number;
    readonly passRate: number | null;
  };
  /** Present on amendments only. */
  readonly reviewer?: string;
}

export interface LegacyResults {
  readonly title: string;
  readonly cases: readonly { readonly name: string; readonly error?: string }[];
}

/** The source's own totals for one arm, which a correct fold of the logs must reproduce. */
export interface ArmSummary {
  readonly trials: number;
  readonly completed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly interrupted: number;
  readonly calls: {
    readonly total: number;
    readonly live: number;
    readonly mock: number;
    /** Present for a replay run only. */
    readonly replay?: number;
  };
  /** Calls dispatched with no recorded outcome. */
  readonly unknownOutcomeCalls: number;
  /** Live calls whose cost is not known: no outcome, or an outcome with no cost. */
  readonly unknownCostCalls: number;
  /** Sum of reported costs, to 4 decimal places. */
  readonly costUsd: number;
}

export interface SummaryFile {
  readonly arms: Readonly<Record<string, ArmSummary>>;
}
