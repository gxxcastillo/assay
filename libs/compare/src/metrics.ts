import type { Metric } from "@assay/records";
import type { ResolvedSide } from "./side";
import type { ComparisonPolicy, Label, MetricComparison, MetricValueState, PolicyDirection } from "./types";
import { compareText, same } from "./util";

const metricValueOf = (metric: Metric | undefined): MetricValueState =>
  metric === undefined
    ? { state: "absent" }
    : metric.value.state === "computed"
      ? { state: "computed", value: metric.value.value }
      : { state: "uncomputable", reason: metric.value.reason };

const definitionOf = (metric: Metric | undefined): MetricComparison["definition"]["baseline"] =>
  metric === undefined
    ? null
    : { unit: metric.unit, direction: metric.direction, aggregation: metric.aggregation };

/** Rounds away floating-point noise so the same records always print the same delta. */
const tidy = (n: number): number => Math.round(n * 1e12) / 1e12;

function applyDirection(direction: PolicyDirection, delta: number): Label | null {
  if (delta === 0) return "unchanged";
  if (direction === "not_directional") return null;
  const better = direction === "higher_is_better" ? delta > 0 : delta < 0;
  return better ? "improved" : "regressed";
}

export interface MetricRules {
  readonly policy: ComparisonPolicy | undefined;
  /**
   * Set when aggregate metrics are the only evidence (no per-case alignment): the reason they may not
   * be compared, or null when the sides' context is established.
   */
  readonly contextBlock: string | null;
  /** Why no metric may be labelled, or null when labels are allowed at the comparison level. */
  readonly labelBlock: string | null;
  /** Whether both sides are assessments of one stored run, as the comparison decided it. */
  readonly sameRun: boolean;
}

/** Compares every metric either side records: a delta only where both sides are computed under one definition. */
export function compareMetrics(
  baseline: ResolvedSide,
  candidate: ResolvedSide,
  rules: MetricRules,
): MetricComparison[] {
  const names = [
    ...new Set([...baseline.assessment.metrics, ...candidate.assessment.metrics].map((m) => m.name)),
  ].sort(compareText);

  return names.map((name): MetricComparison => {
    const b = baseline.assessment.metrics.find((m) => m.name === name);
    const c = candidate.assessment.metrics.find((m) => m.name === name);
    const bv = metricValueOf(b);
    const cv = metricValueOf(c);
    const definition = { baseline: definitionOf(b), candidate: definitionOf(c) };

    let reason: string | null = null;
    if (rules.contextBlock !== null) reason = rules.contextBlock;
    else if (b === undefined || c === undefined) {
      reason = `the metric is recorded on the ${b === undefined ? "candidate" : "baseline"} side only`;
    } else if (bv.state === "uncomputable") reason = `uncomputable on the baseline: ${bv.reason}`;
    else if (cv.state === "uncomputable") reason = `uncomputable on the candidate: ${cv.reason}`;
    else if (!same(b.unit, c.unit) || b.aggregation !== c.aggregation) {
      reason =
        "the sides define the metric differently (unit or aggregation), so their values are not comparable";
    }

    const delta =
      reason === null && bv.state === "computed" && cv.state === "computed"
        ? tidy(cv.value - bv.value)
        : null;
    const state: MetricComparison["state"] = delta === null ? "withheld" : "compared";

    let direction: PolicyDirection | null = null;
    let label: Label | null = null;
    let labelWithheld: string | null = null;
    if (rules.policy !== undefined) {
      if (delta === null) labelWithheld = reason ?? "no delta";
      else if (b !== undefined && c !== undefined && b.direction !== c.direction) {
        labelWithheld = `directions differ: the baseline declares ${b.direction} and the candidate ${c.direction}, so the metric's change is not labelled`;
      } else if (rules.labelBlock !== null) labelWithheld = rules.labelBlock;
      else if (rules.policy.metric === undefined)
        labelWithheld = "the policy states no direction for metrics";
      else if (b !== undefined && c !== undefined) {
        const judgement = rules.policy.metric({
          name,
          baseline: b,
          candidate: c,
          delta,
          baselineSide: baseline.context,
          candidateSide: candidate.context,
          sameRun: rules.sameRun,
        });
        if ("direction" in judgement) {
          direction = judgement.direction;
          label = applyDirection(direction, delta);
          if (label === null) labelWithheld = "the metric has no direction of improvement under the policy";
        } else {
          labelWithheld = `not comparable under the policy: ${judgement.reason}`;
        }
      }
    }
    return {
      name,
      state,
      reason,
      baseline: bv,
      candidate: cv,
      delta,
      definition,
      direction,
      label,
      labelWithheld,
    };
  });
}
