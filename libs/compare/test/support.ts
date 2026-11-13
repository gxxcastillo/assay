import type { RecordId } from "@assay/records";
import type { Store } from "@assay/store";
import { importFromAdapter, referenceAdapter, scorerCorrectionRuns } from "@assay/testing";
import type { BuiltRun, DirectPopulation } from "@assay/testing";
import { compare } from "../src/index";
import type { CompareOptions, ComparisonReport } from "../src/index";

export type AssessmentId = RecordId<"assessment">;

export function assessmentOf(store: Store, built: BuiltRun, armId: string, label: string): AssessmentId {
  const found = store
    .listAssessments({ run: { suite: "answers", key: { scheme: "native", runId: built.runId } }, armId })
    .find((a) => a.record.label === label);
  if (found === undefined) throw new Error(`no ${label} assessment for ${armId} of ${built.runId}`);
  return found.id;
}

export interface Correction {
  readonly before: BuiltRun;
  readonly after: BuiltRun;
  /** `before`'s shared arm, never reviewed. */
  readonly beforeOriginal: AssessmentId;
  /** `after`'s shared arm as scored, before review. */
  readonly afterOriginal: AssessmentId;
  /** `after`'s shared arm after its review round. */
  readonly afterReviewed: AssessmentId;
}

/** Imports the scorer-correction pair into a store. */
export async function importCorrection(store: Store, root: string): Promise<Correction> {
  const { before, after } = scorerCorrectionRuns(root);
  for (const built of [before, after]) {
    await importFromAdapter(store, referenceAdapter, { location: built.location });
  }
  return {
    before,
    after,
    beforeOriginal: assessmentOf(store, before, "A0-current", "original"),
    afterOriginal: assessmentOf(store, after, "A0-current", "original"),
    afterReviewed: assessmentOf(store, after, "A0-current", "reviewed-1"),
  };
}

export function importDirect(store: Store, ...populations: DirectPopulation[]): void {
  for (const p of populations) store.importRecords(p.records);
}

export const flagCodes = (report: ComparisonReport): string[] =>
  report.comparability.flags.map((f) => f.code);

export const flagsOf = (report: ComparisonReport, code: string) =>
  report.comparability.flags.filter((f) => f.code === code);

export function compareDirect(
  store: Store,
  baseline: DirectPopulation,
  candidate: DirectPopulation,
  options?: CompareOptions,
): ComparisonReport {
  return compare(store, baseline.assessment, candidate.assessment, options);
}

export const caseOf = (report: ComparisonReport, caseKey: string) => {
  const found = report.cases.find((c) => c.caseKey === caseKey);
  if (found === undefined) throw new Error(`no case ${caseKey} in the report`);
  return found;
};
