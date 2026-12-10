// Public surface of @assay/results. Other modules in this package are internal. It needs only the
// file system (no `bun:` module), so a consumer reaches it through `@assay/sdk/results` from any runtime
// its adapter loads in.

export { resultsMetrics } from "./declaration";
export type { ResultsDeclaration, ResultsMetric, ResultsProtocol } from "./declaration";
export { ResultsFormatError } from "./errors";
export type { ResultsIssue, ResultsIssueCode } from "./errors";
export { RESULTS_FILE, RESULTS_FORMAT_VERSION } from "./format";
export type { ResultsAssessment, ResultsCase, ResultsManifest } from "./format";
export { RESERVED_WARNINGS, checkResultsManifest, findResults, readResults } from "./read";
export type { FindOptions, ResearchResults, ResultsFile } from "./read";
export { importResults, resultsRecords } from "./records";
