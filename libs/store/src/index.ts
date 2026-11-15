// Public surface of @assay/store. Other modules in this package are internal.

export {
  ArtifactNotStoredError,
  ImportRejectedError,
  NotAStoreError,
  NotAssayCopyError,
  ProjectRestrictedError,
  RunFinalizedError,
  StoreBusyError,
  StoreLocationError,
  StoreNeedsUpgradeError,
  StoreProjectMismatchError,
  UnknownVersionError,
  UnsupportedStoreVersionError,
} from "./errors";
export type { AccessOperation, ImportIssue, ImportIssueCode } from "./errors";
export { describeDeletion } from "./deletion";
export { assertOutsideRepositories, repositoryContaining, resolveStorePath } from "./location";
export type { Environment } from "./location";
export { STORE_SCHEMA_VERSION, SUPPORTED_STORE_VERSIONS } from "./schema";
export { checkOlderStoreAccess, openExistingStore, openStore, readOlderStoreControls } from "./sqlite-store";
export type {
  AccessDecision,
  ActiveRunState,
  AssessmentQuery,
  CopyDeletion,
  DeleteCopyOptions,
  DeleteCopyOutcome,
  DestinationOptIn,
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
