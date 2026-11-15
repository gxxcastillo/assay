import { artifactState, deletedCopies } from "@assay/inspect";
import { ARTIFACT_AVAILABILITY, runIdentityKey } from "@assay/records";
import type { AnyRecord, ArtifactAvailability, ArtifactRecord, RecordId } from "@assay/records";
import type { RunRef, Store, StoredEntry } from "@assay/store";
import { ExportSelectionError } from "./errors";
import type {
  BundleArtifact,
  BundleCompleteness,
  BundleDeletion,
  BundleIdentity,
  BundleRecord,
  BundleRelation,
  EvidenceBundle,
  ExportSelection,
} from "./types";

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const withArticle = (noun: string): string => `${/^[aeiou]/.test(noun) ? "an" : "a"} ${noun}`;

const UNAVAILABLE: readonly ArtifactAvailability[] = ["changed", "missing", "unverifiable", "deleted"];

/** The selection as the bundle states it: sorted, duplicates removed. */
function normalized(selection: ExportSelection): EvidenceBundle["selection"] {
  const runs = new Map<string, RunRef>();
  for (const ref of selection.runs ?? []) runs.set(runIdentityKey("", ref.suite, ref.key), ref);
  return {
    all: selection.all === true,
    runs: [...runs].sort(([a], [b]) => compareText(a, b)).map(([, ref]) => ref),
    assessments: [...new Set(selection.assessments ?? [])].sort(compareText),
    observations: [...new Set(selection.observations ?? [])].sort(compareText),
  };
}

/** What a selection names, or the problems with it. Reads nothing. */
export function requireSelection(selection: ExportSelection): EvidenceBundle["selection"] {
  const chosen = normalized(selection);
  if (!chosen.all && chosen.runs.length + chosen.assessments.length + chosen.observations.length === 0) {
    throw new ExportSelectionError([
      "it names nothing: give at least one run, assessment, or observation, or ask for all",
    ]);
  }
  return chosen;
}

/** The records of the selection and everything needed to interpret them, by exact id. */
class Closure {
  readonly entries = new Map<RecordId, StoredEntry>();
  private readonly pending: RecordId[] = [];

  constructor(private readonly store: Store) {}

  /**
   * Adds a stored version and every stored version of its identity (so both sides of a conflict
   * travel together), then, as they are reached, what each points at and the run each belongs to.
   */
  add(id: RecordId): void {
    if (this.entries.has(id)) return;
    const found = this.store.getVersion(id);
    if (found === undefined) throw new ExportSelectionError([`${id} is not stored in this project`]);
    for (const version of found.versions) {
      if (this.entries.has(version.id)) continue;
      const entry = version.id === found.id ? found : this.store.getVersion(version.id);
      if (entry === undefined) continue;
      this.entries.set(version.id, entry);
      this.pending.push(version.id);
    }
    this.settle();
  }

  private settle(): void {
    for (let id = this.pending.pop(); id !== undefined; id = this.pending.pop()) {
      for (const related of this.store.relations(id).references) this.add(related.id);
      const record = this.entries.get(id)?.record;
      if (
        record !== undefined &&
        (record.kind === "observation" || record.kind === "evaluation" || record.kind === "assessment")
      ) {
        const run = this.store.runOf(id);
        if (run !== undefined) this.add(run.id);
      }
    }
  }
}

function expand(store: Store, chosen: EvidenceBundle["selection"]): Closure {
  const closure = new Closure(store);
  const problems: string[] = [];
  const kindOf = (id: RecordId, kind: AnyRecord["kind"]): boolean => {
    const found = store.getVersion(id);
    if (found === undefined) {
      problems.push(`${id} is not stored in this project`);
      return false;
    }
    if (found.record.kind !== kind) {
      problems.push(`${id} is ${withArticle(found.record.kind)} record, not ${withArticle(kind)}`);
      return false;
    }
    return true;
  };

  const runs: RunRef[] = [...chosen.runs];
  if (chosen.all) runs.push(...store.listRuns().flatMap((s) => (s.evidence === undefined ? [] : [s.ref])));
  for (const ref of runs) {
    const summary = store.getRun(ref);
    if (summary === undefined || summary.evidence === undefined) {
      problems.push(
        summary === undefined
          ? `run ${ref.key.runId} (${ref.suite}) is not stored in this project`
          : `run ${ref.key.runId} (${ref.suite}) is known only by its in-progress status; it has no evidence to export yet`,
      );
      continue;
    }
    closure.add(summary.evidence.id);
    for (const entry of [
      ...store.listObservations({ run: ref }),
      ...store.listEvaluations({ run: ref }),
      ...store.listAssessments({ run: ref }),
    ]) {
      closure.add(entry.id);
    }
  }
  const assessments = [...chosen.assessments];
  if (chosen.all) assessments.push(...store.listAssessments().map((a) => a.id));
  for (const id of new Set(assessments)) if (kindOf(id, "assessment")) closure.add(id);
  for (const id of chosen.observations) if (kindOf(id, "observation")) closure.add(id);
  if (problems.length > 0) throw new ExportSelectionError(problems);
  return closure;
}

/** Where an artifact's bytes could be: the places the runs of the observations that output it were read from. */
function rootsOf(store: Store, users: readonly RecordId<"observation">[]): string[] {
  const roots = new Set<string>();
  for (const observation of users) {
    const run = store.runOf(observation);
    if (run === undefined) continue;
    for (const location of store.getVersion(run.id)?.locations ?? []) roots.add(location);
  }
  return [...roots];
}

/**
 * Reads the selection and everything needed to interpret it out of the store and verifies the
 * artifacts it names. The caller has already passed the store's export check; every read here also
 * passes the store's own access check. Writes nothing.
 */
export async function assembleBundle(store: Store, selection: ExportSelection): Promise<EvidenceBundle> {
  const chosen = requireSelection(selection);
  const { entries } = expand(store, chosen);
  const ids = [...entries.keys()].sort(compareText);

  const records: BundleRecord[] = ids.map((id) => {
    const entry = entries.get(id) as StoredEntry;
    return { id, kind: entry.record.kind, identity: entry.identity, record: entry.record };
  });

  const identities = new Map<string, BundleIdentity>();
  for (const entry of entries.values()) {
    if (identities.has(entry.identity)) continue;
    identities.set(entry.identity, {
      identity: entry.identity,
      kind: entry.record.kind,
      versions: entry.versions.map((v) => ({ id: v.id, storedAt: v.storedAt })),
      conflict: entry.conflict,
    });
  }

  const relations: BundleRelation[] = [];
  for (const id of ids) {
    for (const related of store.relations(id).references) {
      relations.push({ from: id, relation: related.relation, to: related.id });
    }
  }
  relations.sort(
    (a, b) => compareText(a.from, b.from) || compareText(a.relation, b.relation) || compareText(a.to, b.to),
  );

  const deleted = deletedCopies(store);
  const artifacts: BundleArtifact[] = [];
  const deletions: BundleDeletion[] = [];
  const byAvailability = Object.fromEntries(ARTIFACT_AVAILABILITY.map((state) => [state, 0])) as Record<
    ArtifactAvailability,
    number
  >;
  for (const id of ids) {
    const entry = entries.get(id) as StoredEntry;
    if (entry.record.kind !== "artifact") continue;
    const artifactId = id as RecordId<"artifact">;
    const record: ArtifactRecord = entry.record;
    const usedBy: BundleArtifact["usedBy"] = relations
      .filter((r) => r.to === id && r.relation === "output")
      .flatMap((r) => {
        const user = entries.get(r.from)?.record;
        if (user?.kind !== "observation") return [];
        const role = user.outputs.find((o) => o.artifact === id)?.role;
        return role === undefined ? [] : [{ observation: r.from as RecordId<"observation">, role }];
      });
    const state = await artifactState(
      store,
      artifactId,
      record,
      rootsOf(
        store,
        usedBy.map((u) => u.observation),
      ),
      deleted,
    );
    const { availability } = state;
    byAvailability[availability] += 1;
    artifacts.push({
      id: artifactId,
      scope: record.scope,
      name: record.name,
      contentDigest: record.contentDigest,
      size: record.size,
      mediaType: record.mediaType ?? null,
      custody: record.custody,
      locator: record.locator,
      availability,
      reason: state.reason,
      bytes: "not_included",
      usedBy,
    });
    const deletion = deleted.get(artifactId);
    if (deletion !== undefined) {
      deletions.push({
        artifact: artifactId,
        deletedAt: deletion.deletedAt,
        reason: deletion.reason ?? null,
        bytesRemoved: deletion.bytesRemoved,
      });
    }
  }

  const unavailable = UNAVAILABLE.reduce((sum, state) => sum + byAvailability[state], 0);
  const runsNotStored = new Set<string>();
  for (const entry of entries.values()) {
    const r = entry.record;
    if (r.kind === "assessment") {
      const identity = runIdentityKey(store.project, r.suite, r.run);
      if (!identities.has(identity)) runsNotStored.add(identity);
    }
  }
  const completeness: BundleCompleteness = {
    selfContained: artifacts.length === 0,
    artifactBytes: "not_included",
    artifacts: { total: artifacts.length, byAvailability, unavailable },
    runsNotStored: [...runsNotStored].sort(compareText),
    notes: notesOf(artifacts.length, unavailable, runsNotStored.size),
  };

  return {
    format: "assay-evidence-bundle",
    formatVersion: 1,
    project: store.project,
    selection: chosen,
    completeness,
    records,
    identities: [...identities.values()].sort((a, b) => compareText(a.identity, b.identity)),
    relations,
    artifacts,
    deletions,
  };
}

function notesOf(artifacts: number, unavailable: number, runsNotStored: number): string[] {
  const notes: string[] = [];
  if (artifacts > 0) {
    notes.push(
      `not self-contained: ${artifacts} artifact(s) are named by the records and their bytes are not included; each entry says whether its bytes can be had where they are`,
    );
  }
  if (unavailable > 0) {
    notes.push(
      `${unavailable} artifact(s) cannot be had as recorded (changed, missing, unverifiable, or deleted); the records that name them are unchanged`,
    );
  }
  if (runsNotStored > 0) {
    notes.push(
      `${runsNotStored} run(s) named by an assessment are not stored here, so their configuration is not in the bundle`,
    );
  }
  return notes;
}
