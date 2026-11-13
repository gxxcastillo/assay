// Public surface of @assay/adapter-contract. Types, one constant, and a few small pure functions; it
// imports only types from @assay/records, so a consuming repository takes on no runtime weight.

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
  DigestCoverage,
  ImportOutput,
  ImportRequest,
  MetricDeclaration,
  OperationDeclaration,
  OperationName,
} from "./adapter";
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
