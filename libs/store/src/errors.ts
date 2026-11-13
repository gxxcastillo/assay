import type { Issue, RecordId } from "@assay/records";

/** The ways a stored record can be refused on import. */
export type ImportIssueCode =
  "invalid_record" | "wrong_project" | "missing_reference" | "inconsistent_reference";

export interface ImportIssue {
  /** Position of the record in the batch, when the problem belongs to one record. */
  readonly index?: number;
  readonly code: ImportIssueCode;
  readonly message: string;
  /** Validation problems behind an `invalid_record`, with their paths. */
  readonly issues?: readonly Issue[];
}

/** An import was refused as a whole; nothing from the batch was stored. */
export class ImportRejectedError extends Error {
  readonly issues: readonly ImportIssue[];

  constructor(issues: readonly ImportIssue[]) {
    const shown = issues
      .slice(0, 5)
      .map((issue) => `${issue.index === undefined ? "batch" : `record ${issue.index}`}: ${issue.message}`)
      .join("; ");
    const more = issues.length > 5 ? `; and ${issues.length - 5} more` : "";
    super(`import refused, nothing was stored: ${shown}${more}`);
    this.name = "ImportRejectedError";
    this.issues = issues;
  }
}

/** The store file was written by a store version this build does not read. */
export class UnsupportedStoreVersionError extends Error {
  readonly found: number;
  readonly supported: readonly number[];

  constructor(path: string, found: number, supported: readonly number[]) {
    const advice =
      found > Math.max(...supported)
        ? "it was written by a newer Assay; use that version or a different store path"
        : "it predates the oldest version this build can read and there is no migration";
    super(
      `store ${path} has schema version ${found}; this build reads version ${supported.join(", ")}: ${advice}`,
    );
    this.name = "UnsupportedStoreVersionError";
    this.found = found;
    this.supported = supported;
  }
}

/** The file exists but is not an Assay store. Nothing in it was changed. */
export class NotAStoreError extends Error {
  constructor(path: string, why: string) {
    super(`${path} is not an Assay store: ${why}`);
    this.name = "NotAStoreError";
  }
}

/** One store holds one project; the handle was opened for a different one. */
export class StoreProjectMismatchError extends Error {
  readonly stored: string;
  readonly requested: string;

  constructor(path: string, stored: string, requested: string) {
    super(`store ${path} belongs to project ${JSON.stringify(stored)}, not ${JSON.stringify(requested)}`);
    this.name = "StoreProjectMismatchError";
    this.stored = stored;
    this.requested = requested;
  }
}

/**
 * Another writer held the store longer than this handle was willing to wait. The write did not
 * happen; an import can simply be retried because imports are idempotent.
 */
export class StoreBusyError extends Error {
  readonly waitedMs: number;

  constructor(path: string, waitedMs: number, options?: ErrorOptions) {
    super(
      `store ${path} is locked by another writer; gave up after ${waitedMs} ms, nothing was written`,
      options,
    );
    this.name = "StoreBusyError";
    this.waitedMs = waitedMs;
  }
}

export type AccessOperation = "inspect" | "export" | "assess";

/** The project's access restriction forbids the operation. The reason is the one recorded with it. */
export class ProjectRestrictedError extends Error {
  readonly project: string;
  readonly operation: AccessOperation;
  readonly reason: string;

  constructor(project: string, operation: AccessOperation, reason: string) {
    super(`project ${JSON.stringify(project)} is access-restricted, so ${operation} is refused: ${reason}`);
    this.name = "ProjectRestrictedError";
    this.project = project;
    this.operation = operation;
    this.reason = reason;
  }
}

/** A lifecycle update was sent for a run whose completed record is already immutable evidence. */
export class RunFinalizedError extends Error {
  readonly record: RecordId<"run">;

  constructor(record: RecordId<"run">) {
    super(`run is already stored as completed evidence (${record}); its status can no longer be updated`);
    this.name = "RunFinalizedError";
    this.record = record;
  }
}

/** A version was asked for that the store does not hold for that identity. */
export class UnknownVersionError extends Error {
  constructor(identity: string, version: string) {
    super(`version ${version} is not a stored version of ${identity}`);
    this.name = "UnknownVersionError";
  }
}

/** The default store location cannot be used safely. */
export class StoreLocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreLocationError";
  }
}
