// Public surface of @assay/testing: the reference adapter, its source format, and synthetic fixtures.
// Nothing here imports `bun:test`; the conformance suite is `@assay/testing/conformance` and the
// temp-workspace helper is `@assay/testing/workspace`.

export { referenceAdapter } from "./reference/adapter";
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
  syntheticCases,
  unknownCostRun,
  unsignedDirtyMockRun,
} from "./fixtures/cases";
export { checkAdapter } from "./checks";
export type { CheckName, CheckResult, ConformanceFixtures, ConformanceSource } from "./checks";
export { importFromAdapter } from "./import-from-adapter";
