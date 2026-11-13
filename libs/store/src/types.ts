import type {
  AnyRecord,
  AssessmentRecord,
  EvaluationRecord,
  ObservationRecord,
  RecordId,
  RecordKind,
  ReferenceRelation,
  RunKey,
  RunRecord,
  SourceRecord,
} from "@assay/records";
import type { AccessOperation } from "./errors";
import type { Environment } from "./location";

// The public contract of the store. Nothing here mentions the database engine, so the engine can be
// replaced without touching callers.

export interface StoreOptions {
  /** The project this store belongs to. A store holds exactly one project. */
  readonly project: string;
  /** Path of the store file. Defaults to the private per-user location (`resolveStorePath`). */
  readonly path?: string;
  /** Environment used to resolve the default location. Defaults to the process environment. */
  readonly env?: Environment;
  /**
   * How long a write waits for another writer before giving up with a `StoreBusyError`. Writers are
   * serialized; this bounds the wait. Default 5000.
   */
  readonly busyTimeoutMs?: number;
  /** Source of time for import and status timestamps. Defaults to the system clock. */
  readonly clock?: () => Date;
}

/** Names a run the way records do: its suite and run key. */
export interface RunRef {
  readonly suite: string;
  readonly key: RunKey;
}

/** Picks a version other than the first-stored one: logical identity to the chosen version. */
export type Selection = Readonly<Record<string, RecordId>>;

export interface ListOptions {
  readonly select?: Selection;
}

export interface VersionInfo {
  readonly id: RecordId;
  /** When this version was first stored (the store's clock, not the source's). */
  readonly storedAt: string;
}

/**
 * One logical thing and its stored versions. `record` is the selected version: the first-stored one
 * unless another was asked for. Two or more versions of one identity are a conflict, and a conflict
 * never adds to a count: a list holds one entry per identity.
 */
export interface Versioned<R extends AnyRecord = AnyRecord> {
  readonly identity: string;
  readonly id: RecordId<R["kind"]>;
  readonly record: R;
  /** All stored versions in the order stored; the first is the default. */
  readonly versions: readonly VersionInfo[];
  /** Whether the selected version is the first-stored one. */
  readonly isDefault: boolean;
  /** Whether more than one version of this identity is stored. */
  readonly conflict: boolean;
}

/**
 * One time a record was presented to the store: the physical place it was read from and the import
 * attempt. A repeat from the same place and link is not recorded again. Sightings never take part in
 * identity.
 */
export interface Sighting {
  readonly importId: number;
  /** When the store recorded the sighting. */
  readonly importedAt: string;
  /** Where the record says it was read from; only sources and artifacts carry a locator. */
  readonly locator?: string;
  /** The source record this sighting came with. */
  readonly source?: RecordId<"source">;
  /** The importing adapter's own attempt metadata, for source records. */
  readonly attempt?: SourceRecord["attempt"];
}

/** A selected version together with where it was seen. */
export interface StoredEntry<R extends AnyRecord = AnyRecord> extends Versioned<R> {
  readonly sightings: readonly Sighting[];
  /**
   * Every physical place this version has been read from, in the order first seen: its own locators,
   * or, for a kind with none (a run, an observation), those of the sources it was imported with.
   */
  readonly locations: readonly string[];
}

export interface Related {
  readonly relation: ReferenceRelation;
  readonly id: RecordId;
}

export interface Relations {
  /** Versions this record points at. */
  readonly references: readonly Related[];
  /** Records that point at this exact version. */
  readonly referencedBy: readonly Related[];
}

export type ImportResult =
  /** A new logical identity. */
  | "stored"
  /** This exact version was already stored; the import changed no evidence. */
  | "unchanged"
  /** The identity was stored with different content; this version was added beside the others. */
  | "conflict";

export interface ImportOutcome {
  readonly id: RecordId;
  readonly kind: RecordKind;
  readonly identity: string;
  readonly result: ImportResult;
  /** For `conflict`: the versions of the identity stored before this one. */
  readonly conflictsWith?: readonly RecordId[];
}

export interface ImportReport {
  /** Outcomes in the order the records were given. */
  readonly outcomes: readonly ImportOutcome[];
  readonly stored: number;
  readonly unchanged: number;
  readonly conflicts: number;
  /** The import log entry, or undefined when the whole batch was already known (a no-op). */
  readonly importId: number | undefined;
}

/** Lifecycle of a run that is still in progress. It is a mutable status, not evidence. */
export interface ActiveRunState {
  readonly state: "queued" | "running";
  readonly completed?: number;
  readonly total?: number;
}

export type RunStatus =
  | ({ readonly phase: "active"; readonly updatedAt: string } & ActiveRunState)
  | {
      readonly phase: "final";
      readonly completion: "completed" | "interrupted" | "failed" | "unknown";
      readonly record: RecordId<"run">;
    };

export interface RunSummary {
  readonly ref: RunRef;
  readonly identity: string;
  readonly status: RunStatus;
  /** The run's stored evidence; absent while the run is only known by its active status. */
  readonly evidence?: Versioned<RunRecord>;
}

export interface Restriction {
  readonly project: string;
  readonly reason: string;
  readonly since: string;
}

export type AccessDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly project: string;
      readonly operation: AccessOperation;
      readonly reason: string;
    };

export interface KindCounts {
  /** Distinct logical things; this is the number of executions, repetitions, or evaluations. */
  readonly identities: number;
  readonly versions: number;
  /** Identities with more than one stored version. */
  readonly conflicts: number;
}

export interface ObservationQuery {
  readonly run: RunRef;
  readonly armId?: string;
}

export interface EvaluationQuery {
  /** The observation identity an evaluation judges (`identityKey` of the observation). */
  readonly trial?: string;
  readonly run?: RunRef;
  readonly armId?: string;
}

export interface AssessmentQuery {
  readonly run?: RunRef;
  readonly armId?: string;
}

/**
 * The evidence store of one project.
 *
 * Reads (`list*`, `get*`, `relations`, `runOf`, `counts`, `runStatus`) refuse with a
 * `ProjectRestrictedError` while the project is restricted. Writes (`importRecords`, `setRunStatus`)
 * and the restriction calls themselves do not. A new operation that returns evidence calls
 * `requireAccess` first; export is expected to do the same with `"export"`.
 */
export interface Store {
  readonly project: string;
  readonly path: string;

  /**
   * Stores a batch of records as one atomic import. Every record is validated first; the batch is
   * then written in one transaction that also checks that each exact-version reference resolves, so
   * a refused or interrupted import leaves nothing behind. Repeating an import is a no-op; the same
   * identity with different content is stored beside the first version and reported as a conflict.
   * Writers are serialized; a writer that waits longer than `busyTimeoutMs` gets a `StoreBusyError`.
   */
  importRecords(records: readonly unknown[]): ImportReport;

  /** Records the lifecycle of an in-progress run. Refused once the run's record is stored. */
  setRunStatus(ref: RunRef, state: ActiveRunState): void;

  listSources(options?: ListOptions): Versioned<SourceRecord>[];
  /** Runs with stored evidence in the order first stored, then runs known only by an active status. */
  listRuns(options?: ListOptions): RunSummary[];
  /** One run's observations; give `armId` to resolve one arm. */
  listObservations(query: ObservationQuery, options?: ListOptions): Versioned<ObservationRecord>[];
  listEvaluations(query?: EvaluationQuery, options?: ListOptions): Versioned<EvaluationRecord>[];
  listAssessments(query?: AssessmentQuery, options?: ListOptions): Versioned<AssessmentRecord>[];

  /** A logical identity, as its first-stored version or `options.version`. */
  get(identity: string, options?: { readonly version?: RecordId }): StoredEntry | undefined;
  /** An exact stored version. */
  getVersion(id: RecordId): StoredEntry | undefined;
  getRun(ref: RunRef, options?: ListOptions): RunSummary | undefined;
  runStatus(ref: RunRef): RunStatus | undefined;

  /** The exact references of a version, in both directions. */
  relations(id: RecordId): Relations;
  /** The run an observation, evaluation, or assessment version belongs to, when its record is stored. */
  runOf(id: RecordId, options?: ListOptions): Versioned<RunRecord> | undefined;

  counts(): Record<RecordKind, KindCounts>;

  /** The project's restriction, if any. Readable while restricted so a refusal can state its reason. */
  restriction(): Restriction | undefined;
  restrict(reason: string): void;
  lift(): void;
  /** Whether `operation` is allowed now, without throwing. */
  checkAccess(operation: AccessOperation): AccessDecision;
  /** Throws a `ProjectRestrictedError` when `operation` is not allowed. */
  requireAccess(operation: AccessOperation): void;

  close(): void;
}
