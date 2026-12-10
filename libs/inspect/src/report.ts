import {
  additionOfSource,
  canonicalJson,
  evidenceContent,
  executionSourceId,
  observationOrigin,
  runIdentityKey,
  summarizeMembership,
} from "@assay/records";
import type {
  AssessmentRecord,
  Json,
  ObservationRecord,
  RecordId,
  RunRecord,
  SourceRecord,
  Warning,
} from "@assay/records";
import type { RunRef, Selection, Store, StoredEntry, Versioned } from "@assay/store";
import { deletedCopies } from "./artifact";
import { countLineage, countOutcomes, originOf, summarizeCalls } from "./calls";
import { describeIdentity } from "./describe";
import { RunNotFoundError, SubjectNotFoundError, UnknownArmError } from "./errors";
import {
  assessmentContext,
  judgedObservations,
  linkedFiles,
  runVersionsFrom,
  runVersionWith,
  runViewSources,
  sharedRunFileIds,
  sharedRunFiles,
  trialOf,
  trialOutputs,
} from "./evidence";
import type {
  ArmReport,
  AssessmentDetail,
  AssessmentEvidenceReport,
  AssessmentListing,
  AssessmentReport,
  ConflictReport,
  EvaluatorReport,
  NonCompletion,
  ObservationReport,
  ProjectListing,
  RunListing,
  RunReport,
  SourceListing,
  SourceReport,
} from "./types";

// The read side: everything `list` and `show` print, built from a store and (for artifacts) the
// files the evidence points at. Nothing here writes. Every store read refuses while the project is
// restricted, so a restricted project's evidence cannot come out of this module either.

function evaluatorReport(evaluator: AssessmentRecord["evaluator"]): EvaluatorReport {
  return {
    id: evaluator.id,
    revision: evaluator.revision,
    kind: evaluator.kind,
    scorerCommit: evaluator.scorerCommit,
    model: evaluator.model ?? null,
    prompt: evaluator.prompt ?? null,
  };
}

function assessmentLabelOf(store: Store, id: RecordId<"assessment">): string | null {
  const found = store.getVersion(id)?.record;
  return found?.kind === "assessment" ? found.label : null;
}

function assessmentReport(store: Store, entry: Versioned<AssessmentRecord>): AssessmentReport {
  const a = entry.record;
  return {
    id: entry.id,
    identity: entry.identity,
    suite: a.suite,
    run: a.run,
    armId: a.armId ?? null,
    label: a.label,
    evaluator: evaluatorReport(a.evaluator),
    expectationVersion: a.expectationVersion,
    membership: summarizeMembership(a),
    members: a.members,
    metrics: a.metrics,
    supersedes:
      a.supersedes === undefined ? null : { id: a.supersedes, label: assessmentLabelOf(store, a.supersedes) },
    conflict: entry.conflict,
    versions: entry.versions.length,
  };
}

const RESEARCH_NO_CALLS_MESSAGE = "Call counts and billed cost are unavailable for this research result.";

/**
 * A run version's warnings as reports show them, and whether it is a research result that says it
 * holds no calls. A research result is recognized by its source id, in a namespace no other kind of
 * source uses, so another source's warning with the same code changes nothing. The stored record
 * stays as it is.
 */
export function runNotices(
  store: Store,
  run: RunRecord,
): { readonly warnings: readonly Warning[]; readonly declaresNoCalls: boolean } {
  const asStored = { warnings: run.warnings, declaresNoCalls: false };
  const source = run.source === undefined ? undefined : store.getVersion(run.source)?.record;
  const research =
    source?.kind === "source" &&
    (source.sourceId === executionSourceId(run.key.runId) ||
      additionOfSource(source.sourceId, run.key.runId) !== undefined);
  if (!research || !run.warnings.some((w) => w.code === "no_calls_recorded")) return asStored;
  return {
    warnings: run.warnings.map((w) =>
      w.code === "no_calls_recorded" ? { ...w, message: RESEARCH_NO_CALLS_MESSAGE } : w,
    ),
    declaresNoCalls: true,
  };
}

/**
 * Whether a run's calls are recorded, judged over all its trials so that every view of it agrees.
 * Another source may have stored trials with calls under a research result's run identity.
 */
export function areCallsRecorded(
  key: RunRef["key"],
  declaresNoCalls: boolean,
  everyTrial: readonly Versioned<ObservationRecord>[],
): boolean {
  return key.scheme === "native" && (!declaresNoCalls || everyTrial.some((t) => t.record.calls.length > 0));
}

/**
 * Both (or all) stored versions of an identity, with the evidence fields in which they differ. `shown`
 * marks the versions a report shows, when that is not just the one `entry` holds.
 */
function conflictOf(
  store: Store,
  entry: Versioned,
  shown: ReadonlySet<RecordId> = new Set([entry.id]),
): ConflictReport {
  const contents = entry.versions.map((version) => {
    const stored = store.getVersion(version.id);
    if (stored === undefined) return { version, content: {}, shownAs: {} };
    const content = evidenceContent(stored.record);
    // Versions are compared as stored; a run's warnings are then shown as every report shows them.
    const shownAs =
      stored.record.kind === "run"
        ? { ...content, warnings: runNotices(store, stored.record).warnings }
        : content;
    return { version, content, shownAs };
  });
  const fields = new Set(contents.flatMap(({ content }) => Object.keys(content)));
  const differs = [...fields]
    .filter((field) => new Set(contents.map(({ content }) => canonicalJson(content[field] ?? null))).size > 1)
    .sort();
  return {
    kind: entry.record.kind,
    identity: entry.identity,
    label: describeIdentity(entry.identity),
    differs,
    versions: contents.map(({ version, shownAs }) => ({
      id: version.id,
      storedAt: version.storedAt,
      selected: shown.has(version.id),
      fields: Object.fromEntries(differs.map((field) => [field, (shownAs[field] ?? null) as Json])),
    })),
  };
}

function sourceReport(record: SourceRecord, id: RecordId<"source">): SourceReport {
  return {
    id,
    system: record.system,
    sourceId: record.sourceId,
    adapter: record.attempt.adapter,
    importedAt: record.attempt.importedAt,
    operation: record.attempt.operation ?? null,
  };
}

export interface InspectRunOptions {
  /** Restrict the report to one arm of a multi-arm run. */
  readonly armId?: string;
  /** Verify artifacts against the files they point at (default true). Verification is how availability is known. */
  readonly verify?: boolean;
  /** Read a version of a run other than the first-stored one: the run's identity to the chosen record id. */
  readonly select?: Selection;
}

/**
 * Everything the store holds about one run, over the selected arm or all arms: configuration, source
 * state, dataset, warnings, origin, per-arm outcomes and call totals, failures, artifacts verified
 * now, assessments with their membership counts, and any conflicting versions.
 */
export async function inspectRun(
  store: Store,
  ref: RunRef,
  options: InspectRunOptions = {},
): Promise<RunReport> {
  const summary = store.getRun(ref, options.select === undefined ? {} : { select: options.select });
  if (summary === undefined) throw new RunNotFoundError(`run ${ref.key.runId}`);
  const project = store.project;
  const armId = options.armId ?? null;
  const evidence = summary.evidence;

  if (evidence === undefined) {
    // Known only by its in-progress status: no record, so no evidence to show yet.
    if (armId !== null) throw new UnknownArmError(armId, []);
    return {
      kind: "run",
      project,
      id: null,
      identity: summary.identity,
      suite: summary.ref.suite,
      key: summary.ref.key,
      status: summary.status,
      selection: { armId },
      question: null,
      startedAt: null,
      completion: null,
      configuration: null,
      sourceState: null,
      dataset: null,
      scenarioDigestCovers: null,
      warnings: [],
      origin: "none",
      arms: [],
      outcomes: countOutcomes([]),
      calls: summarizeCalls([]),
      callsRecorded: summary.ref.key.scheme === "native",
      lineage: countLineage([]),
      trials: [],
      failures: [],
      artifacts: await trialOutputs(store, [], [], false),
      sharedArtifacts: await sharedRunFiles(store, summary.ref, [], [], [], false),
      assessments: [],
      conflicts: [],
      locations: [],
      source: null,
    };
  }

  const run: RunRecord = evidence.record;
  const known = run.arms.map((arm) => arm.armId);
  if (armId !== null && !known.includes(armId)) throw new UnknownArmError(armId, known);

  const everyTrial = store.listObservations({ run: ref });
  const selected = armId === null ? everyTrial : store.listObservations({ run: ref, armId });
  const trialsOf = (id: string): ObservationRecord[] =>
    everyTrial
      .filter((o) => o.record.key.scheme === "native" && o.record.key.armId === id)
      .map((o) => o.record);
  const arms: ArmReport[] = run.arms.map((arm) => {
    const trials = trialsOf(arm.armId);
    return {
      armId: arm.armId,
      label: arm.label ?? null,
      configuration: arm.configuration,
      selected: armId === null || armId === arm.armId,
      origin: originOf(trials),
      outcomes: countOutcomes(trials),
      calls: summarizeCalls(trials.flatMap((t) => t.calls)),
    };
  });

  const failures: NonCompletion[] = selected.flatMap((o) =>
    o.record.outcome === "completed"
      ? []
      : [
          {
            identity: o.identity,
            key: o.record.key,
            outcome: o.record.outcome,
            error: o.record.error ?? null,
            callsWithoutOutcome: o.record.calls.filter((c) => c.status === "unknown").length,
          },
        ],
  );

  const runEntry = store.getVersion(evidence.id) as StoredEntry<RunRecord>;
  const locations = runEntry.locations;
  const assessments = store.listAssessments({ run: ref, ...(armId === null ? {} : { armId }) });
  const evaluations = store.listEvaluations({ run: ref, ...(armId === null ? {} : { armId }) });
  // Every arm's trials, so that under an arm filter another arm's output is not taken for a shared file.
  const sources = runViewSources(store, runEntry);
  const shared = sharedRunFileIds(store, ref, sources, everyTrial);
  const conflicting = conflictingEntries(
    store,
    evidence,
    sources,
    selected,
    shared,
    assessments,
    evaluations,
  );
  const conflicts = conflicting.map((entry) => conflictOf(store, entry));

  const verify = options.verify ?? true;
  const artifacts = await trialOutputs(store, selected, locations, verify);
  const sharedArtifacts = await sharedRunFiles(store, ref, [runEntry], sources, everyTrial, verify);
  const deletedHere = deletedCopies(store);

  let source: SourceReport | null = null;
  if (run.source !== undefined) {
    const stored = store.getVersion(run.source);
    if (stored?.record.kind === "source") source = sourceReport(stored.record, run.source);
  }

  const notices = runNotices(store, run);

  return {
    kind: "run",
    project,
    id: evidence.id,
    identity: evidence.identity,
    suite: run.suite,
    key: run.key,
    status: summary.status,
    selection: { armId },
    question: run.question ?? null,
    startedAt: run.startedAt,
    completion: run.completion,
    configuration: run.configuration,
    sourceState: run.sourceState,
    dataset: run.dataset,
    scenarioDigestCovers: run.scenarioDigestCovers,
    warnings: notices.warnings,
    origin: originOf(selected.map((o) => o.record)),
    arms,
    outcomes: countOutcomes(selected.map((o) => o.record)),
    calls: summarizeCalls(selected.flatMap((o) => o.record.calls)),
    callsRecorded: areCallsRecorded(run.key, notices.declaresNoCalls, everyTrial),
    lineage: countLineage(selected.map((o) => o.record)),
    trials: selected.map((o) => {
      const calls = summarizeCalls(o.record.calls);
      const deletedOutputs = o.record.outputs.filter((output) => deletedHere.has(output.artifact)).length;
      const original =
        o.record.derivedFrom === undefined ? undefined : store.getVersion(o.record.derivedFrom);
      return {
        id: o.id,
        identity: o.identity,
        key: o.record.key,
        outcome: o.record.outcome,
        origin: observationOrigin(o.record),
        calls: calls.calls,
        billedUsd: calls.billedUsd,
        unknownCostCalls: calls.unknownCostCalls,
        outputs: o.record.outputs.length,
        deletedOutputs,
        conflict: o.conflict,
        derivedFrom:
          o.record.derivedFrom === undefined
            ? null
            : {
                id: o.record.derivedFrom,
                key: original?.record.kind === "observation" ? original.record.key : null,
              },
      };
    }),
    failures,
    artifacts,
    sharedArtifacts,
    assessments: assessments.map((a) => assessmentReport(store, a)),
    conflicts,
    locations,
    source,
  };
}

/**
 * The entries of a run with more than one stored version: the run, its trials, assessments and
 * evaluations, the artifact records its trials point at, its shared files, and the sources of its view.
 * One computation, so `show` and `list` count the same conflicts.
 */
function conflictingEntries(
  store: Store,
  evidence: Versioned<RunRecord>,
  sources: readonly RecordId<"source">[],
  observations: readonly Versioned<ObservationRecord>[],
  sharedFiles: readonly RecordId<"artifact">[],
  assessments: readonly Versioned[],
  evaluations: readonly Versioned[],
): Versioned[] {
  const candidates: Versioned[] = [evidence, ...observations, ...assessments, ...evaluations];
  const referenced = (id: RecordId): void => {
    const stored = store.getVersion(id);
    if (stored !== undefined) candidates.push(store.get(stored.identity) ?? stored);
  };
  for (const observation of observations) {
    for (const output of observation.record.outputs) {
      if (store.getVersion(output.artifact)?.record.kind === "artifact") referenced(output.artifact);
    }
  }
  for (const id of sharedFiles) referenced(id);
  for (const id of sources) {
    if (store.getVersion(id)?.record.kind === "source") referenced(id);
  }

  const seen = new Set<string>();
  return candidates.filter((entry) => {
    if (!entry.conflict || seen.has(entry.identity)) return false;
    seen.add(entry.identity);
    return true;
  });
}

/** One assessment (a population of evaluations), with the warnings of the run its results come from. */
export function inspectAssessment(store: Store, id: RecordId<"assessment">): AssessmentDetail {
  const stored = store.getVersion(id);
  if (stored === undefined || stored.record.kind !== "assessment") {
    throw new SubjectNotFoundError(id);
  }
  const entry = stored as StoredEntry<AssessmentRecord>;
  const run = store.getRun({ suite: entry.record.suite, key: entry.record.run });
  const runWarnings = run?.evidence === undefined ? [] : runNotices(store, run.evidence.record).warnings;
  return {
    kind: "assessment",
    project: store.project,
    assessment: assessmentReport(store, entry),
    run: run?.evidence === undefined ? null : { id: run.evidence.id, warnings: runWarnings },
    warnings: runWarnings,
    conflicts: entry.conflict ? [conflictOf(store, entry)] : [],
  };
}

export interface InspectEvidenceOptions {
  /** Verify artifacts against the files they point at (default true). */
  readonly verify?: boolean;
}

/**
 * An assessment with its evidence: the outputs of the exact trial versions its members' evaluations
 * judged (never another version of the same trial), the shared files of the run it came from, and
 * anything else the operation that made it recorded reading.
 */
export async function inspectAssessmentEvidence(
  store: Store,
  id: RecordId<"assessment">,
  options: InspectEvidenceOptions = {},
): Promise<AssessmentEvidenceReport> {
  store.requireAccess("inspect");
  const detail = inspectAssessment(store, id);
  const entry = store.getVersion(id) as StoredEntry<AssessmentRecord>;
  const ref: RunRef = { suite: entry.record.suite, key: entry.record.run };
  const verify = options.verify ?? true;
  const judged = judgedObservations(store, entry.record);
  const context = assessmentContext(store, ref, entry, judged);

  const artifacts = await trialOutputs(store, judged, context.locations, verify);
  const runs = runVersionsFrom(store, ref, new Set(context.sources));
  const sharedArtifacts = await sharedRunFiles(store, ref, runs, context.sources, judged, verify);
  const listed = new Set([...artifacts.entries, ...sharedArtifacts.entries].map((e) => e.id));
  const roots = [...new Set([...context.locations, ...judged.flatMap((o) => o.locations)])];
  const linkedArtifacts = await linkedFiles(store, entry, listed, roots, verify);

  // An assessment that came with an addition also states the conflicts of that delivery.
  const additions = context.sources.filter((id) => {
    const source = store.getVersion(id)?.record;
    return source?.kind === "source" && additionOfSource(source.sourceId, ref.key.runId) !== undefined;
  });
  const delivery =
    additions.length === 0 ? [] : [...additions, ...sharedArtifacts.entries.map((file) => file.id)];
  const versions = delivery.flatMap((version) => store.getVersion(version) ?? []);
  const shown = new Set(versions.map((e) => e.id));
  const conflicting = new Map(versions.filter((e) => e.conflict).map((e) => [e.identity, e] as const));
  const conflicts = [
    ...detail.conflicts,
    ...[...conflicting.values()].map((e) => conflictOf(store, e, shown)),
  ];

  return { ...detail, conflicts, artifacts, sharedArtifacts, linkedArtifacts };
}

/** One stored version of a trial, as named, with its own outputs. */
export async function inspectObservation(
  store: Store,
  id: RecordId<"observation">,
  options: InspectEvidenceOptions = {},
): Promise<ObservationReport> {
  store.requireAccess("inspect");
  const stored = store.getVersion(id);
  if (stored === undefined || stored.record.kind !== "observation") {
    throw new SubjectNotFoundError(id, "a stored observation record id");
  }
  const entry = stored as StoredEntry<ObservationRecord>;
  const observation = entry.record;
  const ref: RunRef = {
    suite: observation.suite,
    key: { scheme: observation.key.scheme, runId: observation.key.runId },
  };
  const run = runVersionWith(store, ref, entry);
  const warnings = run === undefined ? [] : runNotices(store, run.record).warnings;
  const artifacts = await trialOutputs(store, [entry], run?.locations ?? [], options.verify ?? true);

  // The exact versions shown: this trial version and the file versions it lists.
  const files = artifacts.entries.flatMap((file) => store.getVersion(file.id) ?? []);
  const versions = [entry, ...files];
  const shown = new Set(versions.map((e) => e.id));
  const conflicting = new Map(versions.filter((e) => e.conflict).map((e) => [e.identity, e] as const));

  return {
    kind: "observation",
    project: store.project,
    id: entry.id,
    identity: entry.identity,
    suite: observation.suite,
    key: observation.key,
    ...trialOf(observation.key),
    outcome: observation.outcome,
    error: observation.error ?? null,
    run: run === undefined ? null : { id: run.id, key: run.record.key, warnings },
    warnings,
    conflict: entry.conflict,
    versions: entry.versions.length,
    artifacts,
    conflicts: [...conflicting.values()].map((e) => conflictOf(store, e, shown)),
  };
}

/** The listing of a project that has no store yet: nothing is held, and nothing has been created. */
export function emptyListing(project: string): ProjectListing {
  const none = { identities: 0, versions: 0, conflicts: 0 };
  return {
    project,
    counts: {
      source: none,
      run: none,
      observation: none,
      artifact: none,
      evaluation: none,
      assessment: none,
    },
    sources: [],
    runs: [],
    assessments: [],
  };
}

/** What the project holds: record counts, sources, runs with their warnings, and assessments. */
export function listProject(store: Store): ProjectListing {
  const counts = store.counts();
  const sources: SourceListing[] = store.listSources().map((entry) => ({
    id: entry.id,
    system: entry.record.system,
    sourceId: entry.record.sourceId,
    adapter: entry.record.attempt.adapter,
    importedAt: entry.record.attempt.importedAt,
    locations: store.getVersion(entry.id)?.locations ?? [],
    versions: entry.versions.length,
    conflict: entry.conflict,
  }));

  const warningsByRun = new Map<string, RunListing["warnings"]>();
  const runs: RunListing[] = store.listRuns().map((summary) => {
    const ref = summary.ref;
    const run = summary.evidence?.record;
    const trials = summary.evidence === undefined ? [] : store.listObservations({ run: ref });
    const records = trials.map((t) => t.record);
    const assessments = summary.evidence === undefined ? [] : store.listAssessments({ run: ref });
    const evaluations = summary.evidence === undefined ? [] : store.listEvaluations({ run: ref });
    const sources =
      summary.evidence === undefined
        ? []
        : runViewSources(store, store.getVersion(summary.evidence.id) as StoredEntry<RunRecord>);
    const shared = sharedRunFileIds(store, ref, sources, trials);
    const conflicts =
      summary.evidence === undefined
        ? 0
        : conflictingEntries(store, summary.evidence, sources, trials, shared, assessments, evaluations)
            .length;
    const notices = run === undefined ? undefined : runNotices(store, run);
    const warnings = notices?.warnings ?? [];
    warningsByRun.set(summary.identity, warnings);
    return {
      id: summary.evidence?.id ?? null,
      identity: summary.identity,
      suite: ref.suite,
      key: ref.key,
      status: summary.status,
      completion: run?.completion ?? null,
      startedAt: run?.startedAt ?? null,
      origin: originOf(records),
      arms: (run?.arms ?? []).map((arm) => {
        const own = records.filter((o) => o.key.scheme === "native" && o.key.armId === arm.armId);
        return { armId: arm.armId, trials: own.length, origin: originOf(own) };
      }),
      outcomes: countOutcomes(records),
      calls: summarizeCalls(records.flatMap((o) => o.calls)),
      callsRecorded: areCallsRecorded(ref.key, notices?.declaresNoCalls ?? false, trials),
      assessments: assessments.length,
      conflicts,
      warnings,
    };
  });

  const assessments: AssessmentListing[] = store.listAssessments().map((entry) => {
    const report = assessmentReport(store, entry);
    return {
      id: report.id,
      run: report.run,
      suite: report.suite,
      armId: report.armId,
      label: report.label,
      evaluator: report.evaluator,
      membership: report.membership,
      supersedes: report.supersedes,
      conflict: report.conflict,
      warnings: warningsByRun.get(runIdentityKey(store.project, entry.record.suite, entry.record.run)) ?? [],
    };
  });

  return { project: store.project, counts, sources, runs, assessments };
}
