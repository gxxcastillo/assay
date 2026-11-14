import { isIndependentRepetition, observationOrigin } from "@assay/records";
import type { Call, ObservationRecord } from "@assay/records";
import type { CallTotals, LineageCounts, OriginSummary, OutcomeCounts } from "./types";

const MICRODOLLAR = 1_000_000;

/**
 * Adds up calls. Billed cost is summed only over calls whose cost is known; a call with unknown cost
 * is counted in `unknownCostCalls` and adds nothing, so the total is a floor and the unknowns stay
 * visible next to it. A mock or replayed call is `not_billed`, which is a known zero.
 */
export function summarizeCalls(calls: readonly Call[]): CallTotals {
  let billed = 0;
  let billedCalls = 0;
  let notBilledCalls = 0;
  let unknownCostCalls = 0;
  const byOrigin = { live: 0, mock: 0, replay: 0 };
  const byStatus = { succeeded: 0, failed: 0, unknown: 0 };
  for (const call of calls) {
    byOrigin[call.origin] += 1;
    byStatus[call.status] += 1;
    switch (call.cost.basis) {
      case "billed":
        billed += call.cost.usd;
        billedCalls += 1;
        break;
      case "not_billed":
        notBilledCalls += 1;
        break;
      case "unknown":
        unknownCostCalls += 1;
        break;
    }
  }
  return {
    calls: calls.length,
    byOrigin,
    byStatus,
    billedUsd: Math.round(billed * MICRODOLLAR) / MICRODOLLAR,
    billedCalls,
    notBilledCalls,
    unknownCostCalls,
  };
}

/** The outcome of each trial, counted once per trial. */
export function countOutcomes(observations: readonly ObservationRecord[]): OutcomeCounts {
  const count = (outcome: ObservationRecord["outcome"]): number =>
    observations.filter((o) => o.outcome === outcome).length;
  return {
    trials: observations.length,
    completed: count("completed"),
    failed: count("failed"),
    skipped: count("skipped"),
    interrupted: count("interrupted"),
  };
}

/** The single origin the trials share, `mixed` when they differ, `none` when no trial has one. */
export function originOf(observations: readonly ObservationRecord[]): OriginSummary {
  const origins = new Set(observations.map(observationOrigin).filter((origin) => origin !== "none"));
  if (origins.size === 0) return "none";
  const [only] = origins;
  return origins.size === 1 && only !== undefined ? only : "mixed";
}

/** How many trials derive from another observation (reused or replayed) and how many are independent. */
export function countLineage(observations: readonly ObservationRecord[]): LineageCounts {
  const independent = observations.filter(isIndependentRepetition).length;
  return { derived: observations.length - independent, independent };
}
