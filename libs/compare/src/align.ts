import type { Known } from "@assay/records";
import { casesOf } from "./cases";
import type { CaseData } from "./cases";
import { caseIntegrity } from "./integrity";
import { tallyCriterion } from "./side";
import type { ResolvedSide } from "./side";
import type {
  CriterionOverlap,
  Alignment,
  AlignmentCounts,
  CaseEntry,
  CaseSide,
  CriterionChange,
  CriterionEvidence,
  CriterionTally,
  SideContext,
  ComparisonPolicy,
} from "./types";
import { compareText, same } from "./util";

/**
 * How repetitions contribute to every count in an alignment. Repetition numbers are not used to pair
 * observations: the comparison pairs cases, and each side's repetitions of a case are tallied together.
 */
export const REPETITION_RULE =
  "Cases are paired by case key and scenario digest, never by repetition number. Each side's repetitions of a case are counted together: the case counts once in the alignment, and its criterion results are tallied over that side's independent, completed, assessed observations (failed, interrupted, skipped, and unassessed repetitions stay in the repetition counts and add no results). An observation that reuses or replays another adds no independent repetition. A conflicting stored version of a trial is not another trial; the first-stored version is read unless the caller selects another. A case is labelled only when every independent repetition on both sides was completed and assessed, and both sides hold the same number. A criterion is labelled only when every one of those repetitions has a verdict (passed or not met) on both sides: a result that is unevaluated, errored, missing, or inapplicable in any repetition leaves a side with fewer verdicts than repetitions, so the sides would be counted over different denominators and the criterion is withheld as a different verdict coverage. A case is labelled only when every criterion either side holds is labelled, except a criterion that is inapplicable in every independent repetition on both sides: nothing was ever expected of it, so it carries no label and does not withhold the case.";

/** What a side's scenario digest is declared to cover, when the adapter says. */
function coverage(covers: Known<readonly string[]> | null): readonly string[] | null {
  return covers?.state === "known" ? covers.value : null;
}

const includesInput = (covers: readonly string[] | null): boolean => covers?.includes("input") === true;

/** Whether the declaration says a digest covers input and nothing else, so a differing digest means changed input. */
const inputOnly = (covers: readonly string[] | null): boolean =>
  covers !== null && covers.length === 1 && covers[0] === "input";

function align(
  baseline: CaseData,
  candidate: CaseData,
  covers: { readonly baseline: readonly string[] | null; readonly candidate: readonly string[] | null },
): { readonly alignment: Alignment; readonly inputEquivalence: CaseEntry["inputEquivalence"] } {
  const b = baseline.side.digest;
  const c = candidate.side.digest;
  if (b.state !== "known" || c.state !== "known")
    return { alignment: "same_id", inputEquivalence: "unknown" };
  if (b.digest === c.digest) {
    return {
      alignment: "matched",
      inputEquivalence:
        includesInput(covers.baseline) && includesInput(covers.candidate) ? "established" : "unknown",
    };
  }
  return inputOnly(covers.baseline) && inputOnly(covers.candidate)
    ? { alignment: "changed_input", inputEquivalence: "changed" }
    : { alignment: "changed_identity", inputEquivalence: "unknown" };
}

function expectationsRelation(b: CaseSide, c: CaseSide): CaseEntry["expectations"] {
  if (b.expectations.state !== "known" || c.expectations.state !== "known") return "unknown";
  return same(b.expectations.digests, c.expectations.digests) ? "same" : "differs";
}

function pairCoverage(b: CaseSide, c: CaseSide): NonNullable<CaseEntry["pairCoverage"]> {
  if (b.status === "assessed" && c.status === "assessed") return "both_assessed";
  if (b.status === "failed" || c.status === "failed") return "failed";
  return "unassessed";
}

function describeTally(tally: CriterionTally, states: readonly (keyof CriterionTally)[]): string {
  const parts = states.filter((state) => tally[state] > 0).map((state) => `${state} ${tally[state]}`);
  return parts.length === 0 ? "no results" : parts.join(", ");
}

function describeWithheld(tally: CriterionTally, side: string): string {
  return `no verdict on ${side} (${describeTally(tally, ["unevaluated", "inapplicable", "failed", "missing"])})`;
}

/** Results that are not a verdict, so a tally holding any of them is not a complete evaluation. */
const unfinished = (tally: CriterionTally): number => tally.unevaluated + tally.failed + tally.missing;

/** The verdicts a tally holds: a criterion passed or was not met. An inapplicable result is not one. */
const verdicts = (tally: CriterionTally): number => tally.passed + tally.notMet;

/** The reason a criterion that never applied to a case, on either side, carries no label. */
export const INAPPLICABLE_BOTH_SIDES = "not applicable to this case on either side";

/**
 * Whether a side's results for a criterion are inapplicable in every one of its independent assessed
 * repetitions and nothing else: no verdict, error, unevaluated, or missing result, and one inapplicable
 * result per repetition.
 */
const onlyInapplicable = (tally: CriterionTally, repetitions: number): boolean =>
  repetitions > 0 &&
  tally.inapplicable === repetitions &&
  tally.passed + tally.notMet + tally.failed + tally.unevaluated + tally.missing === 0;

/** What decides whether anything may be labelled, once the whole comparison has been looked at. */
interface LabelRules {
  readonly policy: ComparisonPolicy | undefined;
  /** Why no label can be given for any item, or null when labels are allowed at the comparison level. */
  readonly gateReason: string | null;
  readonly baselineContext: SideContext;
  readonly candidateContext: SideContext;
  /** Whether both sides are assessments of one stored run, as the comparison decided it. */
  readonly sameRun: boolean;
}

/** The criteria of a case both sides assessed, tallied over each side's independent, completed, assessed trials. Unlabelled. */
function criteriaOf(b: CaseData, c: CaseData): CriterionChange[] {
  const evaluationsOf = (data: CaseData) =>
    data.assessed.flatMap((u) => (u.member === undefined ? [] : [u.member]));
  const bm = evaluationsOf(b);
  const cm = evaluationsOf(c);
  const names = [
    ...new Set([...bm, ...cm].flatMap((m) => m.evaluation.results.map((r) => r.criterion))),
  ].sort(compareText);
  const evidenceOf = (data: CaseData, criterion: string): CriterionEvidence[] =>
    data.assessed.flatMap((u) =>
      u.member === undefined
        ? []
        : [
            {
              observation: u.observation.id,
              evaluation: u.member.evaluationId,
              result: u.member.evaluation.results.find((r) => r.criterion === criterion)?.state ?? "missing",
            },
          ],
    );
  return names.map((criterion) => {
    const baseline = tallyCriterion(
      criterion,
      bm.map((m) => m.evaluation),
    );
    const candidate = tallyCriterion(
      criterion,
      cm.map((m) => m.evaluation),
    );
    return {
      criterion,
      baseline,
      candidate,
      changed: !same(baseline, candidate),
      inapplicableOnBothSides:
        onlyInapplicable(baseline, b.side.repetitions.assessed) &&
        onlyInapplicable(candidate, c.side.repetitions.assessed),
      label: null,
      labelWithheld: null,
      evidence: { baseline: evidenceOf(b, criterion), candidate: evidenceOf(c, criterion) },
    };
  });
}

/** Whether every one of a side's verdicts passed, every one was not met, or neither. */
function verdictOf(t: CriterionTally): "passed" | "not_met" | null {
  const other = t.failed + t.unevaluated + t.inapplicable + t.missing;
  if (other > 0) return null;
  if (t.passed > 0 && t.notMet === 0) return "passed";
  return t.notMet > 0 && t.passed === 0 ? "not_met" : null;
}

function overlapOf(
  shared: readonly CaseEntry[],
  notComparable: ReadonlyMap<string, string>,
): CriterionOverlap[] {
  const names = [...new Set(shared.flatMap((e) => e.criteria.map((x) => x.criterion)))].sort(compareText);
  return names.map((criterion) => {
    const counts = { passedBoth: 0, passedBaselineOnly: 0, passedCandidateOnly: 0, passedNeither: 0 };
    let notCounted = 0;
    for (const entry of shared) {
      const found = notComparable.has(entry.caseKey)
        ? undefined
        : entry.criteria.find((x) => x.criterion === criterion);
      const b = found === undefined ? null : verdictOf(found.baseline);
      const c = found === undefined ? null : verdictOf(found.candidate);
      if (b === null || c === null) notCounted += 1;
      else if (b === "passed") counts[c === "passed" ? "passedBoth" : "passedBaselineOnly"] += 1;
      else counts[c === "passed" ? "passedCandidateOnly" : "passedNeither"] += 1;
    }
    return { criterion, ...counts, notCounted };
  });
}

/** Whether a side's independent repetitions of a case were all completed and assessed. */
function completelyAssessed(side: CaseSide): boolean {
  const independent = side.repetitions.observed - side.repetitions.reused;
  return independent > 0 && side.repetitions.assessed === independent;
}

function describeRepetitions(side: CaseSide, name: string): string {
  const { observed, reused, assessed, failed } = side.repetitions;
  const independent = observed - reused;
  const other = independent - assessed - failed;
  return `${name} assessed ${assessed} of ${independent} independent repetitions (${failed} failed or interrupted${other > 0 ? `, ${other} not assessed` : ""})`;
}

/** Why a matched or shared case may not be labelled whatever the policy says, or null when it may. */
function whyNotComparable(
  alignment: Alignment,
  equivalence: CaseEntry["inputEquivalence"],
  b: CaseSide | null,
  c: CaseSide | null,
  expectations: CaseEntry["expectations"],
  integrity: string | null,
): string | null {
  if (b === null || c === null)
    return `the case is on the ${b === null ? "candidate" : "baseline"} side only`;
  switch (alignment) {
    case "changed_input":
      return "the input changed between the sides";
    case "changed_identity":
      return "the scenario identity changed and input equivalence is unknown";
    case "same_id":
      return "only the case id matches; the scenario digest is not known on both sides, so the input is not known to be the same";
    default:
      break;
  }
  if (equivalence !== "established") {
    return "the scenario digest matches but what it covers does not establish that the input is the same";
  }
  if (b.status !== "assessed") return `the baseline is ${b.status}, not assessed`;
  if (c.status !== "assessed") return `the candidate is ${c.status}, not assessed`;
  if (!completelyAssessed(b) || !completelyAssessed(c)) {
    return `partially assessed: every independent repetition must be completed and assessed on both sides (${[
      completelyAssessed(b) ? null : describeRepetitions(b, "the baseline"),
      completelyAssessed(c) ? null : describeRepetitions(c, "the candidate"),
    ]
      .filter((x) => x !== null)
      .join("; ")})`;
  }
  if (b.repetitions.assessed !== c.repetitions.assessed) {
    return `the repetitions differ: ${b.repetitions.assessed} independent repetitions on the baseline against ${c.repetitions.assessed} on the candidate, so their tallies are not like for like`;
  }
  if (expectations !== "same") {
    return expectations === "differs"
      ? "the sides were assessed against different expectations"
      : "the expectations the sides were assessed against are not both known";
  }
  return integrity;
}

export interface AlignmentResult {
  readonly counts: AlignmentCounts;
  /** Every case key, with tallies and no labels; `labelCases` adds labels. */
  readonly cases: readonly CaseEntry[];
  /** Why a case may not be labelled whatever the policy says, by case key; absent for a case that may be. */
  readonly notComparable: ReadonlyMap<string, string>;
  readonly repetitionsDiffer: number;
  readonly expectationsDiffer: number;
  readonly inconsistentDigests: { readonly baseline: number; readonly candidate: number };
}

/** Pairs the two sides' cases, classifies each, and tallies criteria. Gives no labels: see `labelCases`. */
export function alignCases(baseline: ResolvedSide, candidate: ResolvedSide): AlignmentResult {
  const b = casesOf(baseline);
  const c = casesOf(candidate);
  const covers = {
    baseline: coverage(baseline.report.run.scenarioDigestCovers),
    candidate: coverage(candidate.report.run.scenarioDigestCovers),
  };
  const keys = [...new Set([...b.keys(), ...c.keys()])].sort(compareText);
  const notComparable = new Map<string, string>();

  const entries: CaseEntry[] = keys.map((caseKey): CaseEntry => {
    const bd = b.get(caseKey);
    const cd = c.get(caseKey);
    if (bd === undefined || cd === undefined) {
      notComparable.set(
        caseKey,
        `the case is on the ${bd === undefined ? "candidate" : "baseline"} side only`,
      );
      return {
        caseKey,
        alignment: bd === undefined ? "unmatched_candidate" : "unmatched_baseline",
        inputEquivalence: "unknown",
        expectations: "unknown",
        baseline: bd?.side ?? null,
        candidate: cd?.side ?? null,
        pairCoverage: null,
        repetitionsDiffer: false,
        criteria: [],
        changed: true,
        label: null,
        labelBasis: null,
        labelWithheld: null,
      };
    }
    const { alignment, inputEquivalence } = align(bd, cd, covers);
    const expectations = expectationsRelation(bd.side, cd.side);
    const coverageOfPair = pairCoverage(bd.side, cd.side);
    const integrity = [caseIntegrity(baseline, "baseline", bd), caseIntegrity(candidate, "candidate", cd)]
      .filter((x) => x !== null)
      .join("; ");
    const reason = whyNotComparable(
      alignment,
      inputEquivalence,
      bd.side,
      cd.side,
      expectations,
      integrity === "" ? null : integrity,
    );
    if (reason !== null) notComparable.set(caseKey, reason);
    const criteria = coverageOfPair === "both_assessed" ? criteriaOf(bd, cd) : [];
    return {
      caseKey,
      alignment,
      inputEquivalence,
      expectations,
      baseline: bd.side,
      candidate: cd.side,
      pairCoverage: coverageOfPair,
      repetitionsDiffer: bd.side.repetitions.assessed !== cd.side.repetitions.assessed,
      criteria,
      changed:
        alignment !== "matched" ||
        expectations === "differs" ||
        bd.side.status !== cd.side.status ||
        criteria.some((x) => x.changed),
      label: null,
      labelBasis: null,
      labelWithheld: null,
    };
  });

  const shared = entries.filter((e) => e.baseline !== null && e.candidate !== null);
  const count = (a: Alignment): number => entries.filter((e) => e.alignment === a).length;
  const pairs = (x: NonNullable<CaseEntry["pairCoverage"]>): number =>
    shared.filter((e) => e.pairCoverage === x).length;
  const counts: AlignmentCounts = {
    state: "available",
    repetitionRule: REPETITION_RULE,
    cases: { baseline: b.size, candidate: c.size, union: keys.length, shared: shared.length },
    matched: count("matched"),
    changedInput: count("changed_input"),
    changedIdentity: count("changed_identity"),
    sameId: count("same_id"),
    unmatchedBaseline: count("unmatched_baseline"),
    unmatchedCandidate: count("unmatched_candidate"),
    pairs: { bothAssessed: pairs("both_assessed"), failed: pairs("failed"), unassessed: pairs("unassessed") },
    changedCases: shared.filter((e) => e.changed).length,
    criteria: overlapOf(shared, notComparable),
  };
  const inconsistent = (data: Map<string, CaseData>): number =>
    [...data.values()].filter((d) => d.side.digest.state === "inconsistent").length;
  return {
    counts,
    cases: entries,
    notComparable,
    repetitionsDiffer: shared.filter((e) => e.repetitionsDiffer).length,
    expectationsDiffer: shared.filter((e) => e.expectations === "differs").length,
    inconsistentDigests: { baseline: inconsistent(b), candidate: inconsistent(c) },
  };
}

function labelCriterion(
  caseKey: string,
  change: CriterionChange,
  caseReason: string | null,
  rules: LabelRules,
  policy: ComparisonPolicy,
  repetitions: { readonly baseline: number; readonly candidate: number },
): CriterionChange {
  const { baseline, candidate } = change;
  // Nothing was ever expected of a criterion that never applied, so it is no gap. It stays listed with
  // its tallies, unlabelled and saying why; whether the case as a whole may be labelled is decided
  // elsewhere, by the criteria that did apply.
  if (change.inapplicableOnBothSides) return { ...change, labelWithheld: INAPPLICABLE_BOTH_SIDES };
  const verdictless = (tally: CriterionTally, side: string): string | null =>
    verdicts(tally) === 0
      ? describeWithheld(tally, side)
      : unfinished(tally) > 0
        ? `the verdict on ${side} is incomplete (${describeTally(tally, ["passed", "notMet", "unevaluated", "failed", "missing"])}); a label needs every independent repetition evaluated`
        : null;
  // Every repetition needs a verdict on both sides. An inapplicable result is not one, so a side that
  // holds some leaves fewer verdicts than repetitions, and the sides' verdict counts are then taken
  // over different denominators.
  const coverage = (): string | null =>
    verdicts(baseline) === repetitions.baseline &&
    verdicts(candidate) === repetitions.candidate &&
    verdicts(baseline) === verdicts(candidate)
      ? null
      : `different verdict coverage: the baseline holds ${verdicts(baseline)} verdicts over ${repetitions.baseline} independent repetitions (${describeTally(baseline, ["passed", "notMet", "inapplicable"])}) and the candidate ${verdicts(candidate)} over ${repetitions.candidate} (${describeTally(candidate, ["passed", "notMet", "inapplicable"])}); a label needs a verdict from every repetition on both sides`;
  const reason =
    caseReason ??
    verdictless(baseline, "the baseline") ??
    verdictless(candidate, "the candidate") ??
    coverage();
  if (reason !== null) return { ...change, labelWithheld: reason };
  if (policy.criterion === undefined) {
    return { ...change, labelWithheld: "the policy states no rule for criteria" };
  }
  const judgement = policy.criterion({
    caseKey,
    criterion: change.criterion,
    baseline,
    candidate,
    baselineSide: rules.baselineContext,
    candidateSide: rules.candidateContext,
    sameRun: rules.sameRun,
  });
  return "label" in judgement
    ? { ...change, label: judgement.label }
    : { ...change, labelWithheld: `not comparable under the policy: ${judgement.reason}` };
}

/**
 * Labels the cases and criteria of an alignment where the rules allow. Nothing is labelled unless a
 * policy exists, the comparison as a whole passed its gate, the case's input is known to be the same,
 * both sides completed and assessed every independent repetition (the same number of them), the
 * evidence of the case is intact, and the criterion has a verdict from every repetition on both sides.
 * A case is labelled only when every criterion either side holds is labelled, except a criterion that
 * is inapplicable on every independent repetition on both sides, which is neither labelled nor a gap.
 * Every unlabelled item states why.
 */
export function labelCases(alignment: AlignmentResult, rules: LabelRules): CaseEntry[] {
  const { policy } = rules;
  if (policy === undefined) return [...alignment.cases];
  return alignment.cases.map((entry): CaseEntry => {
    const own = alignment.notComparable.get(entry.caseKey) ?? null;
    if (entry.baseline === null || entry.candidate === null) return { ...entry, labelWithheld: own };
    const caseReason = rules.gateReason ?? own;
    const repetitions = {
      baseline: entry.baseline.repetitions.assessed,
      candidate: entry.candidate.repetitions.assessed,
    };
    const criteria = entry.criteria.map((x) =>
      labelCriterion(entry.caseKey, x, caseReason, rules, policy, repetitions),
    );
    const labelled = criteria.filter((x) => x.label !== null);
    const inapplicable = criteria.filter((x) => x.label === null && x.inapplicableOnBothSides);
    const withheld = criteria.filter((x) => x.label === null && !x.inapplicableOnBothSides);
    const labels = new Set(labelled.map((x) => x.label));
    let label: CaseEntry["label"] = null;
    // A case reads as a whole only when every criterion either side holds was labelled: a withheld
    // criterion may be the one that regressed, so it cannot be left out of the summary.
    if (labelled.length > 0 && withheld.length === 0) {
      label =
        labels.has("regressed") && labels.has("improved")
          ? "mixed"
          : labels.has("regressed")
            ? "regressed"
            : labels.has("improved")
              ? "improved"
              : "unchanged";
    }
    return {
      ...entry,
      criteria,
      label,
      labelBasis: { labelled: labelled.length, withheld: withheld.length, inapplicable: inapplicable.length },
      labelWithheld:
        label !== null
          ? null
          : (caseReason ??
            (entry.pairCoverage !== "both_assessed"
              ? `the case is ${entry.pairCoverage} on at least one side`
              : withheld.length === 0
                ? inapplicable.length > 0
                  ? "no criterion could be labelled: every criterion is not applicable to this case on either side"
                  : "no criterion could be labelled"
                : withheld
                    .map(
                      (x) => `criterion ${x.criterion} withheld: ${x.labelWithheld ?? "no reason recorded"}`,
                    )
                    .join("; "))),
    };
  });
}

export type { LabelRules };
