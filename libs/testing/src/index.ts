// Public surface of @assay/testing: the reference adapter, its source format, and synthetic fixtures.
// Nothing here imports `bun:test`; the conformance suite is `@assay/testing/conformance` and the
// temp-workspace helper is `@assay/testing/workspace`.

export { referenceAdapter } from "./reference/adapter";
export { REFERENCE_SCORER_COMMIT, REFERENCE_SCORER_REVISION } from "./reference/assess";
export {
  SYNTHETIC_MODEL,
  SYNTHETIC_PROMPT,
  SYNTHETIC_RATE_USD,
  syntheticJudgeAdapter,
} from "./reference/judge";
export type { SyntheticJudgeOptions } from "./reference/judge";
export { referenceFixtures } from "./fixtures/conformance";
export { FORMAT_VERSION, LEGACY_VERSION, SOURCE_SYSTEM } from "./reference/format";
export type { ArmSummary, RunHeader, SummaryFile } from "./reference/format";
export {
  alterSource,
  copySource,
  writeFrameworkRun,
  writeLegacyRun,
  writeUnsupportedVersionRun,
} from "./fixtures/build";
export type {
  BuiltLegacyRun,
  BuiltRun,
  BuiltTrial,
  CallPlan,
  FrameworkRunOptions,
  TrialKey,
  TrialPlan,
  TrialState,
} from "./fixtures/build";
export {
  failedAndSkippedRun,
  incompleteReviewRun,
  interruptedPaidCallRun,
  legacyRun,
  mockRun,
  multiArmLiveRun,
  reviewedRun,
  scorerCorrectionRuns,
  syntheticCases,
  unknownCostRun,
  unsignedDirtyMockRun,
} from "./fixtures/cases";
export { directPopulation } from "./fixtures/direct";
export type { DirectCase, DirectOptions, DirectPopulation, DirectTrial } from "./fixtures/direct";
export {
  DEFAULT_CONTEXT,
  DEFAULT_METRICS,
  lockedEvaluation,
  summaryComparisonRow,
} from "./fixtures/summaries";
export type {
  ComparisonContext,
  ComparisonMetrics,
  ComparisonRowOptions,
  LockedEvaluation,
  LockedEvaluationOptions,
  LockedMetrics,
  SummaryRow,
} from "./fixtures/summaries";
export { checkAdapter } from "./checks";
export { ASSESS_CHECK_NAMES, CHECK_NAMES, RUN_CHECK_NAMES, checkNamesFor } from "./checks";
export type { CheckName, CheckResult, ConformanceFixtures, ConformanceSource } from "./checks";
export { capturedTransform, placeCopies } from "./captured";
export { importFromAdapter } from "./import-from-adapter";
