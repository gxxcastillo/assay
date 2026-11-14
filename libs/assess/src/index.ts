// Public surface of @assay/assess: reassessing saved evidence through an adapter and recording the
// result as a new assessment. Other modules in this package are internal.

export {
  ArtifactsNotVerifiedError,
  AssessNotOfferedError,
  AssessmentIdentityTakenError,
  AssessmentNotStoredError,
  BasisNotFoundError,
  DispatchRefusedError,
  EvidenceNotUsableError,
  InvalidAssessOutputError,
  InvalidAssessmentRequestError,
} from "./errors";
export type { ArtifactProblem, PermissionDenial } from "./errors";
export { protocolPermission, protocolStatements } from "./protocol";
export type { ProtocolStatement } from "./protocol";
export { recordAssessment, requireRescorePermitted, rescore } from "./rescore";
export type { AssessmentOutcome, RecordAssessmentRequest, RescoreRequest, SpendAuthorization } from "./types";
