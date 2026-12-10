import type {
  AssessmentRecord,
  ObservationKey,
  ObservationRecord,
  RecordId,
  RunRecord,
  SourceRecord,
} from "@assay/records";
import type { RunRef, Store, StoredEntry, Versioned } from "@assay/store";
import { artifactState, deletedCopies } from "./artifact";
import type {
  ArtifactsReport,
  EvidenceFile,
  FileReport,
  LinkedArtifactEntry,
  SharedArtifactEntry,
} from "./types";

// Which files are the evidence of a run, an assessment or a trial, and what verifying each one finds.
// A file is a trial's output, a shared file of a run, or one an assessment's own operation names; it
// is never moved from one of those to another. Reads only: neither the store nor a file is written.

const AVAILABILITY_ORDER = [
  "captured",
  "referenced",
  "changed",
  "missing",
  "unverifiable",
  "deleted",
  "not_checked",
] as const;

type Availability = (typeof AVAILABILITY_ORDER)[number];

const NEEDS_ATTENTION: ReadonlySet<Availability> = new Set(["changed", "missing", "unverifiable", "deleted"]);

interface Wanted<X> {
  readonly id: RecordId<"artifact">;
  /** Where to look for the file, in the order to try. */
  readonly roots: readonly string[];
  readonly label: X;
}

async function fileReport<X extends object>(
  store: Store,
  wanted: readonly Wanted<X>[],
  verify: boolean,
): Promise<FileReport<EvidenceFile & X>> {
  const counts = Object.fromEntries(AVAILABILITY_ORDER.map((state) => [state, 0])) as Record<
    Availability,
    number
  >;
  const entries: (EvidenceFile & X)[] = [];
  const deleted = deletedCopies(store);
  for (const { id, roots, label } of wanted) {
    const record = store.getVersion(id)?.record;
    if (record?.kind !== "artifact") continue;
    const { availability, reason } = await artifactState(store, id, record, roots, deleted, verify);
    counts[availability] += 1;
    entries.push({
      id,
      scope: record.scope,
      name: record.name,
      locator: record.locator,
      size: record.size,
      contentDigest: record.contentDigest,
      custody: record.custody,
      ...label,
      availability,
      reason,
      attention: NEEDS_ATTENTION.has(availability),
    });
  }
  return {
    verified: verify,
    total: entries.length,
    counts,
    attention: entries.filter((e) => e.attention).length,
    entries,
  };
}

/** A trial's arm, case and repetition, as its key states them. */
export function trialOf(key: ObservationKey): {
  readonly armId: string | null;
  readonly caseId: string;
  readonly repetition: number | null;
} {
  return key.scheme === "native"
    ? { armId: key.armId, caseId: key.scenarioId, repetition: key.repetition }
    : { armId: null, caseId: key.caseKey, repetition: null };
}

/**
 * The outputs of exactly these trial versions. Each is looked for where its trial version was read
 * from, then where the run was.
 */
export function trialOutputs(
  store: Store,
  observations: readonly Versioned<ObservationRecord>[],
  runLocations: readonly string[],
  verify: boolean,
): Promise<ArtifactsReport> {
  const wanted = observations.flatMap((observation) => {
    const own = store.getVersion(observation.id)?.locations ?? [];
    const roots = [...new Set([...own, ...runLocations])];
    return observation.record.outputs.map((output) => ({
      id: output.artifact,
      roots,
      label: {
        evidence: "trial_output" as const,
        observation: observation.identity,
        observationId: observation.id,
        ...trialOf(observation.record.key),
        role: output.role,
      },
    }));
  });
  return fileReport(store, wanted, verify);
}

const sightedBy = (entry: StoredEntry, sources: ReadonlySet<RecordId<"source">>): boolean =>
  entry.sightings.some((s) => s.source !== undefined && sources.has(s.source));

/**
 * The files `sources` declare for the run as a whole: artifacts one of those exact source versions
 * brought, scoped to the run's execution id. The source keeps out a file of another run with the same
 * execution id, and of another version of this source. A file that a trial lists as its output, in
 * `trials` or in any trial version those sources brought (of this run, or of another they brought
 * under the same execution id), is that trial's and not shared.
 */
export function sharedRunFileIds(
  store: Store,
  ref: RunRef,
  sources: readonly RecordId<"source">[],
  trials: readonly Versioned<ObservationRecord>[],
): RecordId<"artifact">[] {
  const brought = new Set(sources);
  const own = new Set(trials.flatMap((trial) => trial.record.outputs.map((output) => output.artifact)));
  const found = new Set<RecordId<"artifact">>();
  for (const source of brought) {
    for (const artifact of store.listArtifactsFrom(source)) {
      if (artifact.record.scope === ref.key.runId && !own.has(artifact.id)) found.add(artifact.id);
    }
  }
  const isOutput = (id: RecordId<"artifact">): boolean =>
    store.relations(id).referencedBy.some((related) => {
      if (related.relation !== "output") return false;
      const stored = store.getVersion(related.id);
      return stored !== undefined && sightedBy(stored, brought);
    });
  return [...found].filter((id) => !isOutput(id));
}

/** The files of `sharedRunFileIds`, each verified where the run was read from. */
export function sharedRunFiles(
  store: Store,
  ref: RunRef,
  sources: readonly RecordId<"source">[],
  trials: readonly Versioned<ObservationRecord>[],
  runLocations: readonly string[],
  verify: boolean,
): Promise<FileReport<SharedArtifactEntry>> {
  const wanted = sharedRunFileIds(store, ref, sources, trials).map((id) => ({
    id,
    roots: runLocations,
    label: { evidence: "shared_run" as const },
  }));
  return fileReport(store, wanted, verify);
}

/** The stored run versions that came with any of `sources`, in the order stored. */
function runVersionsFrom(
  store: Store,
  ref: RunRef,
  sources: ReadonlySet<RecordId<"source">>,
): StoredEntry<RunRecord>[] {
  const versions = store.getRun(ref)?.evidence?.versions ?? [];
  return versions.flatMap((version) => {
    const stored = store.getVersion(version.id);
    return stored !== undefined && sightedBy(stored, sources) ? [stored as StoredEntry<RunRecord>] : [];
  });
}

function defaultRunVersion(store: Store, ref: RunRef): StoredEntry<RunRecord> | undefined {
  const evidence = store.getRun(ref)?.evidence;
  return evidence === undefined
    ? undefined
    : (store.getVersion(evidence.id) as StoredEntry<RunRecord> | undefined);
}

/** The run version that came with a source that also brought `entry`, else the one reads use. */
export function runVersionWith(
  store: Store,
  ref: RunRef,
  entry: StoredEntry,
): StoredEntry<RunRecord> | undefined {
  const sources = new Set(entry.sightings.flatMap((s) => (s.source === undefined ? [] : [s.source])));
  return runVersionsFrom(store, ref, sources)[0] ?? defaultRunVersion(store, ref);
}

/** The exact trial versions the members' evaluations judged, each once, in member order. */
export function judgedObservations(
  store: Store,
  assessment: AssessmentRecord,
): StoredEntry<ObservationRecord>[] {
  const judged = new Map<RecordId, StoredEntry<ObservationRecord>>();
  for (const member of assessment.members) {
    const evaluation = store.getVersion(member.evaluation)?.record;
    if (evaluation?.kind !== "evaluation") continue;
    const stored = store.getVersion(evaluation.observation);
    if (stored?.record.kind === "observation") {
      judged.set(stored.id, stored as StoredEntry<ObservationRecord>);
    }
  }
  return [...judged.values()];
}

function sourceOf(store: Store, id: RecordId<"source">): SourceRecord | undefined {
  const record = store.getVersion(id)?.record;
  return record?.kind === "source" ? record : undefined;
}

/** The reassessment a source records, when the source is one. */
function reassessmentOf(store: Store, id: RecordId<"source">) {
  const operation = sourceOf(store, id)?.attempt.operation;
  return operation === undefined || operation.name === "run" ? undefined : operation;
}

/**
 * The source versions whose run files are an assessment's shared evidence, and where that run was
 * read from. In order: the source the assessment came with; for one made by re-scoring, the source of
 * the assessment it started from; the sources of the trials it judged; the run's own. Only a source
 * that brought a version of the run counts.
 */
export function assessmentContext(
  store: Store,
  ref: RunRef,
  entry: Versioned<AssessmentRecord>,
  judged: readonly Versioned<ObservationRecord>[],
): { readonly sources: readonly RecordId<"source">[]; readonly locations: readonly string[] } {
  const contextOf = (candidates: readonly (RecordId<"source"> | undefined)[]) => {
    const sources: RecordId<"source">[] = [];
    const locations = new Set<string>();
    for (const source of new Set(candidates)) {
      if (source === undefined) continue;
      const runs = runVersionsFrom(store, ref, new Set([source]));
      if (runs.length === 0) continue;
      sources.push(source);
      for (const run of runs) for (const location of run.locations) locations.add(location);
    }
    return sources.length === 0 ? undefined : { sources, locations: [...locations] };
  };

  let source = entry.record.source;
  const visited = new Set<RecordId<"source">>();
  while (source !== undefined && !visited.has(source)) {
    const found = contextOf([source]);
    if (found !== undefined) return found;
    visited.add(source);
    const basis = reassessmentOf(store, source)?.basis;
    const earlier = basis === undefined ? undefined : store.getVersion(basis)?.record;
    source = earlier?.kind === "assessment" ? earlier.source : undefined;
  }

  const fallback = defaultRunVersion(store, ref);
  return (
    contextOf(judged.map((o) => o.record.source)) ??
    contextOf([fallback?.record.source]) ?? { sources: [], locations: fallback?.locations ?? [] }
  );
}

/** The files the operations that made this assessment recorded reading, less those already listed. */
export function linkedFiles(
  store: Store,
  entry: StoredEntry<AssessmentRecord>,
  listed: ReadonlySet<RecordId<"artifact">>,
  roots: readonly string[],
  verify: boolean,
): Promise<FileReport<LinkedArtifactEntry>> {
  const sources = new Set(
    [entry.record.source, ...entry.sightings.map((s) => s.source)].filter((s) => s !== undefined),
  );
  const linked = new Set([...sources].flatMap((source) => reassessmentOf(store, source)?.artifacts ?? []));
  const wanted = [...linked]
    .filter((id) => !listed.has(id))
    .map((id) => ({ id, roots, label: { evidence: "assessment_linked" as const } }));
  return fileReport(store, wanted, verify);
}
