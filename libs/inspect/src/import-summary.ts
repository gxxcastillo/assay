import { RECORD_KINDS } from "@assay/records";
import type { ImportReport } from "@assay/store";
import { describeIdentity } from "./describe";
import type { ImportSummary } from "./types";

/** What an import did, by kind, with every conflict named: a conflict is called out, never folded into a total. */
export function summarizeImport(report: ImportReport): ImportSummary {
  const byKind = RECORD_KINDS.map((kind) => {
    const own = report.outcomes.filter((o) => o.kind === kind);
    return {
      kind,
      stored: own.filter((o) => o.result === "stored").length,
      unchanged: own.filter((o) => o.result === "unchanged").length,
      conflicts: own.filter((o) => o.result === "conflict").length,
    };
  }).filter((k) => k.stored + k.unchanged + k.conflicts > 0);
  return {
    total: report.outcomes.length,
    stored: report.stored,
    unchanged: report.unchanged,
    conflicts: report.conflicts,
    noop: report.importId === undefined,
    locationOnly: report.importId !== undefined && report.stored === 0 && report.conflicts === 0,
    byKind,
    conflictList: report.outcomes
      .filter((o) => o.result === "conflict")
      .map((o) => ({
        kind: o.kind,
        identity: o.identity,
        label: describeIdentity(o.identity),
        id: o.id,
        conflictsWith: o.conflictsWith ?? [],
      })),
  };
}
