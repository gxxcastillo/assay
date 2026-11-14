// Public surface of @assay/adapter-contract. Types, one constant, and a few small pure functions; it
// imports from @assay/records (which has no dependencies), so a consuming repository takes on no
// database, store, or file access.

export {
  CONTRACT_VERSION,
  IncompatibleContractError,
  InvalidAdapterError,
  SUPPORTED_CONTRACT_VERSIONS,
  SourceFormatError,
  UnsupportedSourceVersionError,
  adapterProblems,
  defineAdapter,
  isUnsupportedSourceVersion,
  requireSupportedSourceVersion,
} from "./adapter";
export type {
  Adapter,
  AdapterCapabilities,
  AssessDeclaration,
  DigestCoverage,
  ImportOutput,
  ImportRequest,
  MetricDeclaration,
  OperationDeclaration,
  OperationDestination,
  OperationName,
  RunDeclaration,
} from "./adapter";
export { AssessRefusedError, assessCoverageProblems, isAssessRefused, parseAssessOutput } from "./assess";
export type {
  AssessOutput,
  AssessRequest,
  AssessUsage,
  AssessedOutput,
  AssessedTrial,
  EvaluatorReference,
  ParsedAssessOutput,
  ScorerState,
} from "./assess";
export {
  RUN_MODES,
  RUN_OUTCOMES,
  RunRefusedError,
  isRunMode,
  isRunRefused,
  offeredRunModes,
  parseRunOutput,
  runDispatchDecision,
} from "./run";
export type { ParsedRunOutput, RunMode, RunOutcome, RunOutput, RunRequest } from "./run";
export { CONFIG_VERSION, ProjectConfigError, parseProjectConfig, validateProjectConfig } from "./config";
export type {
  AdapterModuleReference,
  ConfigProblem,
  ConfigResult,
  ProjectConfig,
  SourceLocation,
} from "./config";
export { evaluateDispatch } from "./gate";
export type {
  Destination,
  DispatchDecision,
  DispatchRequest,
  Permission,
  Refusal,
  RefusalCheck,
  SpendDispatch,
} from "./gate";
