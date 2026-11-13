// Public surface of @assay/store. Other modules in this package are internal.

export {
  ImportRejectedError,
  NotAStoreError,
  ProjectRestrictedError,
  RunFinalizedError,
  StoreBusyError,
  StoreLocationError,
  StoreProjectMismatchError,
  UnknownVersionError,
  UnsupportedStoreVersionError,
} from "./errors";
export type { AccessOperation, ImportIssue, ImportIssueCode } from "./errors";
export { assertOutsideRepositories, resolveStorePath } from "./location";
export type { Environment } from "./location";
export { STORE_SCHEMA_VERSION, SUPPORTED_STORE_VERSIONS } from "./schema";
export { openExistingStore, openStore } from "./sqlite-store";
export type {
  AccessDecision,
  ActiveRunState,
  AssessmentQuery,
  EvaluationQuery,
  ImportOutcome,
  ImportReport,
  ImportResult,
  KindCounts,
  ListOptions,
  ObservationQuery,
  Related,
  Relations,
  Restriction,
  RunRef,
  RunStatus,
  RunSummary,
  Selection,
  Sighting,
  Store,
  StoreOptions,
  StoredEntry,
  VersionInfo,
  Versioned,
} from "./types";
