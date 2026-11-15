import type { EvidenceBundle, ExportResult } from "@assay/export";
import type { ArtifactAvailability, RecordKind } from "@assay/records";
import { indent, lines, plural, shortId } from "./format";

// What `assay export` reports: what is in the bundle, how the records relate, and which artifacts it
// names and whether their bytes can be had. The bundle itself is the file; this is the receipt.

export interface ExportAssessment {
  readonly id: string;
  readonly label: string;
  readonly armId: string | null;
  readonly run: string;
  readonly members: {
    readonly total: number;
    readonly original: number;
    readonly amended: number;
    readonly carriedForward: number;
  };
  readonly supersedes: string | null;
}

export interface ExportView {
  readonly project: string;
  readonly store: string;
  readonly destination: { readonly kind: "local"; readonly path: string; readonly bytes: number };
  readonly digest: string;
  readonly format: { readonly name: string; readonly version: number };
  readonly selection: EvidenceBundle["selection"];
  readonly records: {
    readonly total: number;
    readonly byKind: Readonly<Partial<Record<RecordKind, number>>>;
  };
  readonly identities: { readonly total: number; readonly conflicts: number };
  readonly relations: { readonly total: number; readonly byRelation: Readonly<Record<string, number>> };
  readonly assessments: readonly ExportAssessment[];
  readonly artifacts: {
    readonly total: number;
    readonly bytes: "not_included";
    readonly byAvailability: Readonly<Record<ArtifactAvailability, number>>;
    readonly unavailable: number;
    readonly entries: readonly {
      readonly id: string;
      readonly name: string;
      readonly custody: string;
      readonly availability: ArtifactAvailability;
      readonly reason: string | null;
    }[];
  };
  readonly deletions: EvidenceBundle["deletions"];
  readonly selfContained: boolean;
  readonly runsNotStored: readonly string[];
  readonly notes: readonly string[];
}

const tally = (items: readonly string[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const item of items) counts[item] = (counts[item] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
};

/** The receipt for a delivered bundle, read from the bundle itself so it can say nothing the file does not. */
export function viewOf(result: ExportResult, store: string): ExportView {
  const bundle = result.bundle;
  const assessments: ExportAssessment[] = [];
  for (const r of bundle.records) {
    if (r.record.kind !== "assessment") continue;
    const members = r.record.members;
    assessments.push({
      id: r.id,
      label: r.record.label,
      armId: r.record.armId ?? null,
      run: r.record.run.runId,
      members: {
        total: members.length,
        original: members.filter((m) => m.basis === "original").length,
        amended: members.filter((m) => m.basis === "amended").length,
        carriedForward: members.filter((m) => m.basis === "carried_forward").length,
      },
      supersedes: r.record.supersedes ?? null,
    });
  }
  return {
    project: bundle.project,
    store,
    destination: { kind: "local", path: result.delivery.path, bytes: result.delivery.bytes },
    digest: result.digest,
    format: { name: bundle.format, version: bundle.formatVersion },
    selection: bundle.selection,
    records: { total: bundle.records.length, byKind: tally(bundle.records.map((r) => r.kind)) },
    identities: {
      total: bundle.identities.length,
      conflicts: bundle.identities.filter((i) => i.conflict).length,
    },
    relations: { total: bundle.relations.length, byRelation: tally(bundle.relations.map((r) => r.relation)) },
    assessments,
    artifacts: {
      total: bundle.artifacts.length,
      bytes: bundle.completeness.artifactBytes,
      byAvailability: bundle.completeness.artifacts.byAvailability,
      unavailable: bundle.completeness.artifacts.unavailable,
      entries: bundle.artifacts.map((a) => ({
        id: a.id,
        name: a.name,
        custody: a.custody,
        availability: a.availability,
        reason: a.reason,
      })),
    },
    deletions: bundle.deletions,
    selfContained: bundle.completeness.selfContained,
    runsNotStored: bundle.completeness.runsNotStored,
    notes: bundle.completeness.notes,
  };
}

const counts = (byKind: Readonly<Record<string, number | undefined>>): string =>
  Object.entries(byKind)
    .filter(([, n]) => (n ?? 0) > 0)
    .map(([kind, n]) => `${kind} ${n}`)
    .join(", ");

function selectionText(s: EvidenceBundle["selection"]): string {
  const parts: string[] = [];
  if (s.all) parts.push("all runs and assessments");
  if (s.runs.length > 0) {
    parts.push(`${plural(s.runs.length, "run")} (${s.runs.map((r) => r.key.runId).join(", ")})`);
  }
  if (s.assessments.length > 0) parts.push(plural(s.assessments.length, "assessment"));
  if (s.observations.length > 0) parts.push(plural(s.observations.length, "observation"));
  return parts.join("; ");
}

export function formatExport(view: ExportView): string {
  const a = view.artifacts;
  const notObtainable = a.entries.filter((e) =>
    ["changed", "missing", "unverifiable", "deleted"].includes(e.availability),
  );
  return lines(
    `exported project ${view.project} to ${view.destination.path} (${plural(view.destination.bytes, "byte")}, owner-only)`,
    `digest ${view.digest} (of the bundle's canonical content; the same selection of the same store is the same bytes)`,
    `selection: ${selectionText(view.selection)}`,
    "",
    "IN THE BUNDLE",
    indent(`records      ${view.records.total} (${counts(view.records.byKind)}), each exactly as stored`),
    indent(
      `identities   ${view.identities.total}${view.identities.conflicts === 0 ? "" : `, ${view.identities.conflicts} with conflicting versions (every stored version of each is included)`}`,
    ),
    indent(
      `relations    ${view.relations.total} exact references between those records (${counts(view.relations.byRelation) || "none"})`,
    ),
    indent(
      `assessments  ${view.assessments.length}${view.assessments.length === 0 ? "" : `, with ${view.assessments.reduce((n, x) => n + x.members.total, 0)} members in all`}`,
    ),
    view.assessments.flatMap((x) => [
      indent(`${x.label}${x.armId === null ? "" : ` / arm ${x.armId}`} (run ${x.run}) ${shortId(x.id)}`, 4),
      indent(
        `members ${x.members.total}: original ${x.members.original}, amended ${x.members.amended}, carried forward ${x.members.carriedForward}; ${
          x.supersedes === null ? "supersedes nothing" : `supersedes ${shortId(x.supersedes)}`
        }`,
        6,
      ),
    ]),
    view.runsNotStored.length === 0
      ? undefined
      : indent(`runs named by an assessment but not stored here: ${view.runsNotStored.join(", ")}`),
    "",
    `ARTIFACTS (${a.total} named; their bytes are NOT included)`,
    a.total === 0
      ? indent("none")
      : indent(
          Object.entries(a.byAvailability)
            .filter(([, n]) => n > 0)
            .map(([state, n]) => `${state} ${n}`)
            .join(", "),
        ),
    notObtainable.map((e) =>
      indent(
        `${e.availability.padEnd(12)} ${e.name} ${shortId(e.id)}${e.reason === null ? "" : ` -- ${e.reason}`}`,
      ),
    ),
    view.deletions.length === 0
      ? undefined
      : indent(
          `${plural(view.deletions.length, "deleted copy", "deleted copies")} among them: the records are unchanged and say the copy was deleted`,
        ),
    "",
    view.selfContained
      ? "SELF-CONTAINED: the records name no artifact, so nothing the bundle refers to lives elsewhere"
      : [
          `NOT SELF-CONTAINED: ${plural(a.total, "artifact")} named by the records, none of them included.`,
          indent(
            `${a.unavailable === 0 ? "Each one can be had where it is kept, as recorded (checked now)." : `${a.unavailable} cannot be had as recorded.`} The bundle holds the digest and size each one needs to be found and checked.`,
          ),
        ],
    view.notes.length === 0 ? undefined : view.notes.map((n) => indent(`note: ${n}`)),
  );
}
