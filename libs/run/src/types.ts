import type { RunMode, RunOutcome } from "@assay/adapter-contract";
import type { CallTotals, LineageCounts, NonCompletion, OriginSummary, OutcomeCounts } from "@assay/inspect";
import type { Json, Known, OperationUsage, RecordId, RunAttempt, RunKey } from "@assay/records";
import type { ImportReport, Store } from "@assay/store";

/**
 * Where a run's records go, for a caller that does not want a store created unless there is something
 * to store. `run` calls `open` only when it has records to write: a replay's earlier runs, or what the
 * runner left. A refusal, an adapter that will not run, or a run that preserved nothing never opens one.
 * The caller closes whatever it opened.
 */
export interface RunStoreSource {
  readonly project: string;
  /** The store, when the project already has one: its access decision is read before anything is written. */
  readonly existing: Store | undefined;
  /**
   * Returns the store to write to (the existing one, or a new one it creates); called at most once, and
   * only when something is about to be written or read back from it.
   */
  open(): Store;
}

/** One earlier run a replay draws from, imported before the runner was called, with what the store did with it. */
export interface ReplayImport {
  readonly location: string;
  readonly sourceVersion: string;
  readonly report: ImportReport;
}

/** What a caller may say about spending. Absent counts as not authorized. Only a live run reads it. */
export interface RunSpendAuthorization {
  readonly authorized: boolean;
  /** The project's cap in USD, supplied by the person who authorized the spend. A live run needs a positive one. */
  readonly capUsd?: number;
}

export interface DelegatedRunRequest {
  /** The suite or task to run, by the name the project's runner knows it by. */
  readonly suite: string;
  /**
   * `mock`, `replay`, or `live`. Anything else is refused as a malformed request, so the type is wide
   * enough for a caller that passes on what a person typed.
   */
  readonly mode: string;
  /** When the run is requested (ISO 8601 with a time zone); the time of the import's attempt. Assay reads no clock. */
  readonly ranAt: string;
  /** The run id wanted, when the runner lets it be chosen. */
  readonly runId?: string;
  /** Where the runner should write its native files; absent means the adapter's own default location. */
  readonly output?: string;
  /** Earlier native run locations a replay draws from (replay only; at least one then). */
  readonly replayFrom?: readonly string[];
  /** Adapter-specific options as plain JSON; Assay does not interpret them. Default `{}`. */
  readonly options?: Json;
  readonly spend?: RunSpendAuthorization;
  /**
   * Hosted destinations to treat as opted into for this call, by name, in addition to those enabled
   * in the store (`store.enableDestination`), which are always honored. Default none.
   */
  readonly optedInDestinations?: readonly string[];
  /** Aborted when the person interrupts the run; passed to the adapter. */
  readonly signal?: AbortSignal;
}

/** What one imported run holds, as the stored records say (never what the runner claimed). */
export interface RunEvidence {
  readonly id: RecordId<"run">;
  readonly key: RunKey;
  readonly suite: string;
  /** Where the adapter said the native files are. */
  readonly location: string;
  /** How the stored run record says the run ended, or missing. */
  readonly completion: Known<"completed" | "interrupted" | "failed">;
  readonly origin: OriginSummary;
  readonly outcomes: OutcomeCounts;
  /**
   * Calls by status and cost. Calls dispatched with no recorded outcome (`byStatus.unknown`) and calls
   * whose cost is unknown (`unknownCostCalls`) are counted apart from billed ones and never as zero.
   */
  readonly calls: CallTotals;
  /** Completed trials' saved outputs, counted over the trials that completed. */
  readonly outputs: number;
  /** Trials that replay or reuse saved results (linked to their original, not independent repetitions) and independent ones. */
  readonly lineage: LineageCounts;
  /** Trials that did not complete, with the error the source recorded and any call left with no outcome. */
  readonly failures: readonly NonCompletion[];
}

export interface PreservationReport {
  /** Whether any of the runner's native files were taken into the history. */
  readonly preserved: boolean;
  /** The locations the adapter reported. */
  readonly reported: readonly string[];
  /** The locations Assay imported. */
  readonly imported: readonly string[];
  /** One plain sentence saying what was kept, or that nothing was and why. */
  readonly statement: string;
}

export interface DelegatedRun {
  readonly suite: string;
  readonly mode: RunMode;
  /** How the runner says it ended. */
  readonly outcome: RunOutcome;
  /** Why the run did not complete, when it did not. */
  readonly reason: string | undefined;
  readonly preservation: PreservationReport;
  /** The runs that were imported, from the stored records. Empty when nothing was preserved. */
  readonly runs: readonly RunEvidence[];
  /** The source record of each imported location, which carries the attempt (`source.attempt.operation`). */
  readonly attempts: readonly RecordId<"source">[];
  readonly operation: RunAttempt;
  /** Usage the adapter reported: present if and only if the adapter declares that run can spend. Unknown cost is never zero. */
  readonly usage: OperationUsage | undefined;
  /** What the adapter chose to report about the run. */
  readonly summary: Json;
  /** The adapter's warnings, then what Assay noticed. */
  readonly warnings: readonly string[];
  /**
   * For a replay: the earlier runs that were imported first, each with the store's report. They are
   * stored whatever happens to the replay itself, so a later failure leaves them (`stored` says how
   * many records were new).
   */
  readonly replayedFrom: readonly ReplayImport[];
  /** What the store did with the batch; undefined when nothing was imported. Anything but `stored` and `unchanged` is a conflict to report. */
  readonly report: ImportReport | undefined;
  /**
   * `stored`: new evidence was added. `already_present`: every record was already stored (the files
   * were imported before), so nothing was added and the delegated attempt was not recorded again.
   * `conflicts`: see `report`. `nothing_preserved`: no files were taken into the history.
   */
  readonly status: "stored" | "already_present" | "conflicts" | "nothing_preserved";
}
