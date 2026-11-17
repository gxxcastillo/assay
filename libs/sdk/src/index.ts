// The package a consuming repository depends on to write an adapter: the adapter contract, the records
// it returns, the Git state and object lookups an adapter may read its scorer's repository with, and the
// types of the comparison policy it may supply. Re-exports only; nothing is defined here. The consuming
// repository never names an internal package. Code that needs `bun:test` is in `@assay/sdk/testing`, and
// code that needs `bun:sqlite` is in `@assay/sdk/sqlite` and `@assay/sdk/record`.

export * from "@assay/adapter-contract";
export * from "@assay/git";
export * from "@assay/records";
export type {
  Acceptance,
  ComparisonPolicy,
  CriterionContext,
  CriterionJudgement,
  CriterionTally,
  Label,
  MetricContext,
  MetricJudgement,
  PolicyDirection,
  PolicyIdentity,
  ScorerDifference,
  ScorerDifferenceKind,
  SideContext,
} from "@assay/compare";
