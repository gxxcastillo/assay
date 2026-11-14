import type { DelegatedRun, RunEvidence } from "@assay/run";
import type { ImportSummary } from "@assay/inspect";
import type { OperationUsage } from "@assay/records";
import { describeKey } from "@assay/inspect";
import {
  callsText,
  delegationLines,
  describeUsage,
  indent,
  know,
  lines,
  outcomesText,
  plural,
  shortId,
} from "./format";

// Plain text for what `assay run` did. The view is plain data (it is also what `--json` prints);
// nothing here decides anything. It keeps three things apart that a run can leave behind: what
// completed, what is known to have gone wrong, and what cannot be known (a paid call whose outcome was
// never recorded, a cost no one reported). The last is never rounded to zero.

export interface RunView {
  readonly project: string;
  readonly store: string | null;
  readonly adapter: { readonly name: string; readonly version: string; readonly system: string };
  readonly ranAt: string;
  readonly suite: DelegatedRun["suite"];
  readonly mode: DelegatedRun["mode"];
  readonly outcome: DelegatedRun["outcome"];
  readonly reason: string | null;
  readonly status: DelegatedRun["status"];
  readonly preservation: DelegatedRun["preservation"];
  readonly runs: DelegatedRun["runs"];
  readonly attempts: DelegatedRun["attempts"];
  readonly operation: DelegatedRun["operation"];
  readonly usage: OperationUsage | null;
  readonly summary: DelegatedRun["summary"];
  readonly warnings: DelegatedRun["warnings"];
  /** The earlier runs a replay drew from, imported first. */
  readonly replayedFrom: readonly {
    readonly location: string;
    readonly sourceVersion: string;
    readonly records: ImportSummary;
  }[];
  /** What the store did with the delegated run's own records; null when nothing was preserved. */
  readonly records: ImportSummary | null;
}

function runLines(run: RunEvidence): string[] {
  const unknownCalls = run.calls.byStatus.unknown;
  const incomplete = run.failures;
  const withoutOutcome = incomplete.filter((f) => f.callsWithoutOutcome > 0);
  return [
    `run ${run.key.runId}   (${run.key.scheme}, suite ${run.suite}, ${shortId(run.id)})`,
    indent(`files        ${run.location}`),
    indent(`recorded as  ${know(run.completion, (c) => c)}; origin ${run.origin}`),
    indent(outcomesText(run.outcomes)),
    indent(callsText(run.calls, run.calls.calls > 0 || run.outcomes.trials > 0)),
    "",
    `COMPLETED  ${plural(run.outcomes.completed, "trial")}, ${plural(run.outputs, "saved output")}`,
    run.lineage.derived === 0
      ? indent(`${run.lineage.independent} independent`)
      : indent(
          `${plural(run.lineage.derived, "trial")} replay a saved result and are linked to their originals: no new repetition, no new spend (${run.lineage.independent} independent)`,
        ),
    "",
    `KNOWN ERRORS  (${incomplete.length}): trials that did not complete`,
    incomplete.length === 0
      ? indent("none")
      : incomplete.map((f) =>
          indent(`${describeKey(f.key)}: ${f.outcome}${f.error === null ? "" : ` -- ${f.error}`}`),
        ),
    "",
    `UNKNOWN  paid calls with no recorded outcome: ${unknownCalls}; calls with unknown cost: ${run.calls.unknownCostCalls}`,
    unknownCalls === 0 && run.calls.unknownCostCalls === 0
      ? indent("none")
      : [
          ...withoutOutcome.map((f) =>
            indent(
              `${describeKey(f.key)}: ${plural(f.callsWithoutOutcome, "call")} dispatched and never recorded as finished; whether it was billed is unknown`,
            ),
          ),
          indent("an unknown cost is not zero; check the provider's own records for these calls"),
        ],
  ].flat();
}

export function formatDelegatedRun(view: RunView): string {
  const { preservation, operation, records } = view;
  const earlierAdded = view.replayedFrom.reduce((sum, r) => sum + r.records.stored + r.records.conflicts, 0);
  const status =
    view.status === "nothing_preserved"
      ? earlierAdded === 0
        ? "nothing was stored"
        : "nothing from this run was stored (the earlier runs it replays from were imported, see below)"
      : view.status === "already_present"
        ? "already stored: these files were imported before, so nothing was added (no new execution, repetition, or spend)"
        : view.status === "stored"
          ? "newly stored"
          : `stored with ${plural(records?.conflicts ?? 0, "conflict")}, see below`;
  const head =
    view.outcome === "completed"
      ? `ran suite ${view.suite} (${view.mode}): completed`
      : `ran suite ${view.suite} (${view.mode}): ${view.outcome.toUpperCase()}${view.reason === null ? "" : ` -- ${view.reason}`}`;
  return lines(
    head,
    indent(`project ${view.project}${view.store === null ? "" : `   store ${view.store}`}`),
    indent(`ran at ${view.ranAt} through adapter ${view.adapter.name} ${view.adapter.version}`),
    indent(`${preservation.preserved ? "preserved" : "NOT PRESERVED"}: ${preservation.statement}`),
    indent(`history: ${status}`),
    ...view.replayedFrom.map((r) =>
      indent(
        `replayed from ${r.location} (imported first: stored ${r.records.stored}, unchanged ${r.records.unchanged})`,
      ),
    ),
    ...delegationLines(operation).map((l) => indent(l)),
    indent(
      view.usage === null
        ? "usage: none reported (this adapter does not spend)"
        : `usage: ${describeUsage(view.usage)}`,
    ),
    view.mode === "live" && view.usage?.cost.basis === "unknown"
      ? indent("COST UNKNOWN: some paid call has no recorded cost or outcome; it is not zero")
      : undefined,
    ...view.runs.flatMap((run) => ["", ...runLines(run)]),
    view.runs.length === 0 && preservation.reported.length > 0
      ? ["", `files the runner left (not imported): ${preservation.reported.join("; ")}`]
      : undefined,
    view.attempts.length === 0
      ? undefined
      : indent(`attempt record ${view.attempts.map(shortId).join(", ")}`),
    records === null
      ? undefined
      : indent(
          `records: stored ${records.stored}, unchanged ${records.unchanged}, conflicts ${records.conflicts} (of ${plural(records.total, "record")})`,
        ),
    records === null || records.conflicts === 0
      ? undefined
      : [
          "",
          `CONFLICTS (${records.conflicts}): records of this run differ from evidence already stored under the same identity.`,
          "Both versions are kept; the first-stored version is the default. Nothing was overwritten.",
          ...records.conflictList.flatMap((c) => [
            indent(c.label),
            indent(
              `new version ${shortId(c.id)}; earlier ${c.conflictsWith.map(shortId).join(", ") || "(none)"}`,
              4,
            ),
          ]),
        ],
    view.warnings.length === 0 ? undefined : ["", ...view.warnings.map((w) => `WARNING: ${w}`)],
    view.runs.length === 0 ? undefined : ["", `inspect it: assay show ${view.runs[0]?.key.runId}`],
  );
}
