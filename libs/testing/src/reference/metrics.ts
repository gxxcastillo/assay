import { known } from "@assay/records";
import type { MetricDeclaration } from "@assay/adapter-contract";
import type { EvaluationRecord, Metric } from "@assay/records";

/** The metrics this adapter emits, with the meaning the source does not state. `field` is the source's own name. */
export const METRIC_FIELDS = [
  {
    field: "gatesPassed",
    name: "gates_passed",
    direction: "higher_is_better",
    aggregation: "sum",
    unit: "count",
  },
  {
    field: "gatesTotal",
    name: "gates_total",
    direction: "not_directional",
    aggregation: "sum",
    unit: "count",
  },
  {
    field: "pendingReview",
    name: "pending_review",
    direction: "lower_is_better",
    aggregation: "sum",
    unit: "count",
  },
  {
    field: "passRate",
    name: "pass_rate",
    direction: "higher_is_better",
    aggregation: "rate",
    unit: "fraction",
  },
] as const;

export const METRICS: readonly MetricDeclaration[] = METRIC_FIELDS.map((m) => ({
  name: m.name,
  unit: known(m.unit),
  direction: m.direction,
  aggregation: m.aggregation,
}));

/** Sums the count metrics over a population's evaluations; the pass rate is passed over total gates. */
export function populationMetrics(evaluations: readonly EvaluationRecord[]): Metric[] {
  const sum = (name: string): number =>
    evaluations.reduce((total, e) => {
      const metric = e.metrics.find((m) => m.name === name);
      return total + (metric?.value.state === "computed" ? metric.value.value : 0);
    }, 0);
  const passed = sum("gates_passed");
  const total = sum("gates_total");
  return METRICS.map((m) => {
    const value =
      m.name === "gates_passed"
        ? passed
        : m.name === "gates_total"
          ? total
          : m.name === "pending_review"
            ? sum("pending_review")
            : undefined;
    return {
      ...m,
      value:
        value !== undefined
          ? { state: "computed" as const, value }
          : total > 0
            ? { state: "computed" as const, value: passed / total }
            : { state: "uncomputable" as const, reason: "no gates were evaluated in this population" },
    };
  });
}
