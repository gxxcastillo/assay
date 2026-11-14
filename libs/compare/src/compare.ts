import type { RecordId } from "@assay/records";
import type { Store } from "@assay/store";
import { alignCases, labelCases } from "./align";
import type { AlignmentResult } from "./align";
import { SelectionNotReadError } from "./errors";
import { collectFlags } from "./flags";
import { comparisonIntegrity } from "./integrity";
import { compareMetrics } from "./metrics";
import { analyzeContext, analyzeScorers } from "./rules";
import type { ContextAnalysis } from "./rules";
import { describeKeySpace, resolveSide } from "./side";
import { REPORT_VERSION } from "./types";
import type {
  AlignmentSection,
  CaseEntry,
  CompareOptions,
  Comparability,
  ComparisonReport,
  Flag,
  LabelStatus,
  PolicyIdentity,
} from "./types";

function whyContextBlocks(context: ContextAnalysis): string {
  const parts: string[] = [];
  if (context.dataset === "differs") parts.push("the datasets differ");
  if (context.dataset === "unknown") parts.push("the dataset is not known on both sides");
  if (context.expectationVersion === "differs") parts.push("the expectation versions differ");
  if (context.expectationVersion === "unknown")
    parts.push("the expectation version is not known on both sides");
  if (context.context === "differs")
    parts.push(`the declared context differs (${context.contextKeys.join(", ")})`);
  if (context.protocol === "differs") parts.push("the declared protocol differs");
  if (context.context === "unstated" && context.protocol === "unstated") {
    parts.push("neither side states a comparison context");
  }
  return `no per-case evidence exists, so aggregate metrics are compared only under one established context, and it is not: ${parts.join("; ")}`;
}

/** Flags that withhold no metric label at the population level: each is decided per metric, or is a stated limit. */
const NOT_POPULATION_FLAGS: readonly string[] = ["uncomputable_metrics", "metric_directions_differ"];

/**
 * Why an aggregate metric may not be labelled: a metric aggregates every case on both sides, so its
 * labels need the whole compared population to be like for like (each case on both sides, input known
 * to be the same, assessed completely and equally, its evidence intact) and nothing known to be missing
 * from either side. Every `incomplete` flag counts (an unassessed or failed unit, a pending review, a
 * conflicting version, a run not stored, and so on) except those decided per metric. When no cases
 * were paired (`alignment` is null) there is no population to check cases against, and the absence of
 * per-case data is the stated limit that makes the metrics the only evidence, so only the flags apply.
 * Null when the population qualifies.
 */
function whyPopulationBlocks(alignment: AlignmentResult | null, comparability: Comparability): string | null {
  const parts: string[] = [];
  if (alignment !== null) {
    const byReason = new Map<string, number>();
    for (const reason of alignment.notComparable.values())
      byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
    if (byReason.size > 0) {
      parts.push(
        `${alignment.notComparable.size} of ${alignment.counts.cases.union} case(s) are not shown to be like for like (${[
          ...byReason,
        ]
          .map(([reason, n]) => `${n}: ${reason}`)
          .join("; ")})`,
      );
    }
  }
  const incomplete = [
    ...new Set(
      comparability.flags
        .filter(
          (f) =>
            f.severity === "incomplete" &&
            !NOT_POPULATION_FLAGS.includes(f.code) &&
            (alignment !== null || f.code !== "per_case_data_unavailable"),
        )
        .map((f) => f.code),
    ),
  ];
  if (incomplete.length > 0) parts.push(`the evidence is incomplete (${incomplete.join(", ")})`);
  return parts.length === 0
    ? null
    : `aggregate metrics are labelled only when the whole compared population is like for like and complete: ${parts.join("; ")}`;
}

/**
 * Compares two assessments, each named by its exact record id, over what the store holds. The report
 * says which records each side resolved to; pairs cases by case key and scenario digest; counts the
 * matched, changed, unmatched, failed, and unassessed populations with their denominators; counts
 * coverage by state; flags everything that limits the comparison; and links every case to its
 * observation and evaluation records.
 *
 * Without a policy the report holds counts, deltas, overlap, and coverage only: nothing is labelled an
 * improvement or a regression. With a policy, a label (per case, per criterion, or per aggregate metric)
 * is given only when the comparison as a whole is not flagged incomparable, the scorers and expectation
 * versions are comparable, no evidence the whole comparison rests on is missing or in conflict, and
 * the item itself is like for like: a case's input is known to be the same, every independent
 * repetition on both sides was completed and assessed, its evidence is intact, and every criterion it
 * holds is labelled; a criterion has a verdict from every repetition on both sides; a metric's whole
 * population is like for like and complete and its definition (unit, aggregation, direction) is the
 * same on both sides. Every withheld label states why. The function reads through the store's public interface, never writes,
 * and refuses while the project is restricted. It throws `SelectionNotReadError` when `select` names a
 * record the comparison does not read.
 */
export function compare(
  store: Store,
  baseline: RecordId<"assessment">,
  candidate: RecordId<"assessment">,
  options: CompareOptions = {},
): ComparisonReport {
  store.requireAccess("inspect");
  const { policy, select } = options;
  const b = resolveSide(store, "baseline", baseline, select);
  const c = resolveSide(store, "candidate", candidate, select);
  if (select !== undefined) {
    // A selection that no side reads would silently change nothing: refuse it instead.
    const read = new Set(
      [b, c].flatMap((s) => [
        ...(s.run === undefined ? [] : [s.run.identity]),
        ...s.units.map((u) => u.identity),
      ]),
    );
    const unread = Object.keys(select).filter((identity) => !read.has(identity));
    if (unread.length > 0) throw new SelectionNotReadError(unread);
  }

  const context = analyzeContext(b, c);
  const scorer = analyzeScorers(b, c, policy, context.sameRun);

  // Which cases can be paired at all.
  const unmatchable: Flag[] = [];
  let unavailable: string | null = null;
  if (b.assessment.suite !== c.assessment.suite) {
    unavailable = `the sides belong to different suites (${b.assessment.suite}, ${c.assessment.suite}); case keys are scoped to a suite and are not matched across suites`;
    unmatchable.push({ code: "suite_differs", severity: "incomparable", side: "both", message: unavailable });
  } else if (!b.perCase || !c.perCase) {
    unavailable = `per-case results are unavailable on the ${
      !b.perCase && !c.perCase ? "baseline and the candidate" : !b.perCase ? "baseline" : "candidate"
    }, so cases cannot be paired; this is a stated limit of the evidence, not an error`;
  } else if (b.keySpace === null || c.keySpace === null || b.keySpace !== c.keySpace) {
    unavailable = `the sides' case keys are not in one key space (baseline: ${describeKeySpace(b.keySpace)}; candidate: ${describeKeySpace(c.keySpace)}), so case keys cannot be matched`;
    unmatchable.push({
      code: "case_keys_differ",
      severity: "incomparable",
      side: "both",
      message: unavailable,
    });
  }

  const alignment: AlignmentResult | null = unavailable === null ? alignCases(b, c) : null;
  const comparability = collectFlags({
    baseline: b,
    candidate: c,
    scorer,
    context,
    policy,
    alignment,
    unmatchable,
  });

  // What would stop any label, whatever the item: the expectations or the scorers are not comparable,
  // the comparison is flagged incomparable for any reason, or evidence it rests on as a whole is not
  // intact.
  const gateReasons: string[] = [];
  if (policy !== undefined) {
    // With paired cases the expectation version is decided per case, by each case's expectation digest.
    if (alignment === null && context.expectationVersion !== "same") {
      gateReasons.push(
        context.expectationVersion === "differs"
          ? "the sides were assessed against different expectation versions"
          : "the expectation version is not known on both sides",
      );
    }
    if (!scorer.comparable) {
      gateReasons.push(
        `the scorers are not shown to be comparable (${scorer.differences.join(", ")}) and the policy ${
          scorer.acceptance === null ? "was not asked" : `does not accept: ${scorer.acceptance.reason}`
        }; differences may reflect the scorer change`,
      );
    }
    const incomparable = [
      ...new Set(comparability.flags.filter((f) => f.severity === "incomparable").map((f) => f.code)),
    ];
    if (incomparable.length > 0) {
      gateReasons.push(
        `the comparison is flagged incomparable (${incomparable.join(", ")}), so nothing is labelled`,
      );
    }
    // Evidence problems that cannot be placed in one case withhold every label; those that can are
    // decided per case when the cases are paired.
    const integrity = comparisonIntegrity([b, c]);
    if (integrity.length > 0) {
      gateReasons.push(
        `evidence the whole comparison rests on is not intact, so nothing is labelled (${integrity.join("; ")})`,
      );
    }
  }
  const gateReason = gateReasons.length === 0 ? null : gateReasons.join("; ");

  let section: AlignmentSection;
  let cases: readonly CaseEntry[] = [];
  if (alignment === null) {
    section = { state: "unavailable", reason: unavailable ?? "cases cannot be paired" };
  } else {
    section = alignment.counts;
    cases = labelCases(alignment, {
      policy,
      gateReason,
      baselineContext: b.context,
      candidateContext: c.context,
      sameRun: context.sameRun,
    });
  }

  const metrics = compareMetrics(b, c, {
    policy,
    contextBlock: alignment === null && !context.established ? whyContextBlocks(context) : null,
    labelBlock: gateReason ?? whyPopulationBlocks(alignment, comparability),
    sameRun: context.sameRun,
  });

  const identity: PolicyIdentity | null =
    policy === undefined
      ? null
      : { id: policy.id, version: policy.version, settings: policy.settings ?? null };
  const labels: LabelStatus = {
    state: policy === undefined ? "no_policy" : gateReason === null ? "available" : "withheld",
    policy: identity,
    reasons: gateReasons,
    scorerDifference:
      scorer.acceptance === null ? null : { ...scorer.acceptance, differences: [...scorer.differences] },
  };

  return {
    kind: "comparison",
    reportVersion: REPORT_VERSION,
    project: store.project,
    baseline: b.report,
    candidate: c.report,
    policy: identity,
    comparability,
    alignment: section,
    cases,
    metrics,
    labels,
  };
}
