// Public surface of @assay/artifacts. Other modules in this package are internal.

export {
  ArtifactLocatorError,
  ArtifactReadError,
  readArtifact,
  referenceFile,
  verifyArtifact,
  verifyAtAny,
  verifyWhere,
} from "./artifacts";
export type { ArtifactSpec, VerifiedAt, Verification, VerifyOptions } from "./artifacts";
