import type { AssessmentReport, ImportSummary } from "@assay/inspect";
import type { Json, OperationAttempt, OperationUsage, RecordId } from "@assay/records";
import { indent, know, lines, plural, shortId } from "./format";

// Plain text for what `assay rescore` did. The view is plain data (it is also what `--json` prints);
// nothing here decides anything.

export interface ScorerView {
  readonly commit: string | null;
  /** `null` when the assessment does not say. */
  readonly dirty: boolean | null;
  readonly changedPaths: readonly string[];
}

export interface RescoreView {
  readonly project: string;
  readonly store: string;
  readonly adapter: { readonly name: string; readonly version: string; readonly system: string };
  readonly assessedAt: string;
  /** The assessment that was rescored; it is unchanged. */
  readonly basis: AssessmentReport;
  /** The new assessment. */
  readonly assessment: AssessmentReport & { readonly scorer: ScorerView; readonly settings: Json };
  readonly attempt: RecordId<"source">;
  readonly operation: OperationAttempt;
  readonly evaluations: number;
  /** `stored`: new records were added. `already_present`: the same rescore was stored before, nothing was added. `conflicts`: see `records`. */
  readonly status: "stored" | "already_present" | "conflicts";
  readonly records: ImportSummary;
}

const usd = (n: number): string => `$${n.toFixed(4)}`;

function assessmentHead(a: AssessmentReport): string {
  return `${a.label}${a.armId === null ? "" : ` (arm ${a.armId})`}, run ${a.run.runId} (${a.run.scheme}), suite ${a.suite}, ${shortId(a.id)}`;
}

function evaluatorText(a: AssessmentReport): string {
  const e = a.evaluator;
  const model = e.model === null ? "" : `; model ${e.model}`;
  return `${e.id} revision ${e.revision} (${e.kind})${model}`;
}

function scorerText(a: AssessmentReport & { scorer: ScorerView }): string {
  const commit = know(a.evaluator.scorerCommit, (c) => c);
  const dirty =
    a.scorer.dirty === null
      ? "dirty state not stated"
      : a.scorer.dirty
        ? `dirty${a.scorer.changedPaths.length === 0 ? "" : ` (${a.scorer.changedPaths.join(", ")})`}`
        : "clean";
  return `scorer commit ${commit}, ${dirty}`;
}

export function usageText(operation: OperationAttempt): string {
  const u = operation.usage;
  if (u === undefined) return "none (this evaluator does not spend)";
  return describeUsage(u);
}

/** What an adapter reported it used: calls, tokens, and cost (an unknown cost is said to be unknown). */
export function describeUsage(u: OperationUsage): string {
  const tokens =
    u.inputTokens === undefined && u.outputTokens === undefined
      ? "tokens not reported"
      : `tokens in ${u.inputTokens ?? "not reported"}, out ${u.outputTokens ?? "not reported"}`;
  const cost =
    u.cost.basis === "billed"
      ? `cost ${usd(u.cost.usd)} billed`
      : u.cost.basis === "not_billed"
        ? "cost: not billed"
        : `cost unknown (${u.cost.reason})`;
  return `${plural(u.calls, "call")}; ${tokens}; ${cost}`;
}

export function formatRescore(view: RescoreView): string {
  const { basis, assessment: made, operation, records } = view;
  const status =
    view.status === "already_present"
      ? "already stored: this rescore was recorded before, so nothing was added (no new evaluation, no cost)"
      : view.status === "stored"
        ? "newly stored"
        : `stored with ${plural(records.conflicts, "conflict")}, see below`;
  const spend =
    operation.spend.state === "not_required"
      ? "not required (the evaluator cannot spend)"
      : `authorized${operation.spend.capUsd === undefined ? ", no cap given" : `, cap ${usd(operation.spend.capUsd)}`}`;
  const destination =
    operation.destination.kind === "local"
      ? "local: nothing left this machine"
      : `hosted ${JSON.stringify(operation.destination.name)} (opted in)`;
  return lines(
    `rescored ${assessmentHead(basis)}`,
    indent("the original assessment and its evaluations are unchanged"),
    `new assessment ${assessmentHead(made)}   ${status}`,
    indent(`project ${view.project}   store ${view.store}`),
    indent(`evaluator ${evaluatorText(made)}; ${scorerText(made)}`),
    indent(`expectations ${know(made.expectationVersion, (v) => v)}`),
    indent(`assessed at ${view.assessedAt} through adapter ${view.adapter.name} ${view.adapter.version}`),
    indent(`evaluations recorded: ${view.evaluations}`),
    indent(`usage: ${usageText(operation)}`),
    indent(`spend: ${spend}`),
    indent(`destination: ${destination}`),
    indent(`outputs verified against their recorded digests before scoring: ${operation.artifacts.length}`),
    indent(`attempt record ${shortId(view.attempt)}`),
    indent(
      `records: stored ${records.stored}, unchanged ${records.unchanged}, conflicts ${records.conflicts} (of ${plural(records.total, "record")})`,
    ),
    records.conflicts === 0
      ? undefined
      : [
          "",
          `CONFLICTS (${records.conflicts}): records of this rescore differ from evidence already stored under the same identity.`,
          "Both versions are kept; the first-stored version is the default. Nothing was overwritten.",
          ...records.conflictList.flatMap((c) => [
            indent(c.label),
            indent(
              `new version ${shortId(c.id)}; earlier ${c.conflictsWith.map(shortId).join(", ") || "(none)"}`,
              4,
            ),
          ]),
        ],
    "",
    `compare it with the original: assay compare --baseline ${basis.id} --candidate ${made.id}`,
  );
}
