// Public surface of @assay/records. Other modules in this package are internal.

export {
  additionArtifactName,
  additionOfSource,
  additionSourceId,
  executionSourceId,
  readAdditionArtifactName,
  readAdditionSourceId,
} from "./addition";
export { DIGEST_PATTERN, canonicalJson, digestJson } from "./canonical";
export type { Digest } from "./canonical";
export type { Issue, IssueCode, Json } from "./check";
export { isIndependentRepetition, observationOrigin, recordReferences, summarizeMembership } from "./derive";
export type { MembershipSummary, Reference, ReferenceRelation } from "./derive";
export {
  compareEvidence,
  contentDigest,
  evidenceContent,
  identityKey,
  recordId,
  runIdentityKey,
} from "./identity";
export type { EvidenceRelation } from "./identity";
export { PROJECT_ID_PATTERN, PROJECT_ID_RULE, isProjectId } from "./project-id";
export {
  ARTIFACT_AVAILABILITY,
  RECORD_KINDS,
  SCHEMA_VERSIONS,
  SUPPORTED_SCHEMA_VERSIONS,
  isTimestamp,
  known,
  missing,
  operationUsageProblems,
} from "./records";
export type {
  AnyRecord,
  ArtifactAvailability,
  ArtifactRecord,
  AssessmentRecord,
  Call,
  Cost,
  CriterionResult,
  Evaluator,
  EvaluationRecord,
  Known,
  Metric,
  ObservationKey,
  ObservationRecord,
  OperationAttempt,
  OperationUsage,
  Origin,
  ReassessmentAttempt,
  RecordId,
  RecordKind,
  RunAttempt,
  RunKey,
  RunRecord,
  SourceRecord,
  Warning,
} from "./records";
export { RecordValidationError, parseRecord, validateRecord } from "./validate";
export type { ValidationResult } from "./validate";
