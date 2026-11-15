import { isRunRefused, parseRunOutput } from "@assay/adapter-contract";
import type { Adapter, RunDeclaration, RunMode, RunOutcome } from "@assay/adapter-contract";
import { countLineage, countOutcomes, originOf, summarizeCalls } from "@assay/inspect";
import { operationUsageProblems, recordId } from "@assay/records";
import type {
  AnyRecord,
  OperationUsage,
  RecordId,
  RunAttempt,
  RunRecord,
  SourceRecord,
} from "@assay/records";
import type { ImportReport, Store } from "@assay/store";
import {
  InvalidRunOutputError,
  ReplayRefusedError,
  ReplaySourceError,
  RunEvidenceNotImportedError,
  RunNotStoredError,
  RunnerFailedError,
} from "./errors";
import type { SpendKnowledge } from "./errors";
import { readLocation } from "./import";
import { preflightRun } from "./preflight";
import type {
  DelegatedRun,
  DelegatedRunRequest,
  PreservationReport,
  ReplayImport,
  RunEvidence,
  RunStoreSource,
} from "./types";

// `run`: delegate to the project's own runner through the adapter, then take what it wrote into the
// same history as an imported run. The order is fixed: the request's form, access, the adapter's
// declaration, the dispatch gate (all in `preflightRun`, before anything is written or run); for a
// replay, the earlier runs it draws from are read and judged, then imported (through the same checks
// as the runner's own files) so the replayed trials' links to their originals resolve; the runner; a check of what it reported; the adapter's own `import` of each
// location it reported (atomic and idempotent, exactly what `assay import` does); one atomic import of
// everything with the attempt recorded on each source record. The adapter never touches the store.

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What is known about spending from whatever the adapter returned, trusting only a usage that is one. */
function spendKnowledge(output: unknown, mode: RunMode): SpendKnowledge & { readonly locations: string[] } {
  const raw = isObject(output) ? output.usage : undefined;
  const usage =
    raw !== undefined && operationUsageProblems(raw).length === 0 ? (raw as OperationUsage) : undefined;
  const reported = isObject(output) && Array.isArray(output.locations) ? output.locations : [];
  return {
    usage,
    // A live run whose usage is not known may have made calls; their cost is unknown, never zero.
    spendUnknown: mode === "live" && usage === undefined,
    locations: reported.filter((l): l is string => typeof l === "string"),
  };
}

function operationOf(
  declaration: RunDeclaration,
  mode: RunMode,
  outcome: RunOutcome,
  capUsd: number | undefined,
  replayFrom: readonly string[] | undefined,
  usage: OperationUsage | undefined,
): RunAttempt {
  const declared = declaration.destination;
  return {
    name: "run",
    mode,
    outcome,
    decision: "allowed",
    destination:
      declared === undefined || declared.kind === "local"
        ? { kind: "local" }
        : { kind: "hosted", name: declared.name, optedIn: true },
    spend:
      mode === "live"
        ? { state: "authorized", control: "supported", ...(capUsd === undefined ? {} : { capUsd }) }
        : { state: "not_required" },
    ...(replayFrom === undefined ? {} : { replayFrom: [...replayFrom] }),
    ...(usage === undefined ? {} : { usage }),
  };
}

function preservationOf(
  outcome: RunOutcome,
  capture: Adapter["capabilities"]["capture"],
  reported: readonly string[],
  imported: readonly string[],
): PreservationReport {
  const kept = imported.length;
  let statement: string;
  if (kept > 0) {
    statement =
      outcome === "completed"
        ? `the runner's native files (${kept} location${kept === 1 ? "" : "s"}) were imported into the history`
        : `the run did not complete; what the runner captured (${kept} location${kept === 1 ? "" : "s"}) was imported into the history`;
  } else if (capture === "end_of_run") {
    statement = `nothing was preserved: this runner captures evidence only at the end of a completed run, and this run ${outcome === "failed" ? "failed" : "was interrupted"}, so there is no evidence to import`;
  } else {
    statement = "nothing was preserved: the runner reported no captured files";
  }
  return { preserved: kept > 0, reported, imported, statement };
}

function evidenceOf(store: Store, record: RunRecord, location: string): RunEvidence | undefined {
  const ref = { suite: record.suite, key: record.key };
  const stored = store.getRun(ref)?.evidence;
  if (stored === undefined) return undefined;
  const versioned = store.listObservations({ run: ref });
  const observations = versioned.map((o) => o.record);
  return {
    id: stored.id,
    key: stored.record.key,
    suite: stored.record.suite,
    location,
    completion: stored.record.completion,
    origin: originOf(observations),
    outcomes: countOutcomes(observations),
    calls: summarizeCalls(observations.flatMap((o) => o.calls)),
    outputs: observations.reduce((sum, o) => sum + (o.outcome === "completed" ? o.outputs.length : 0), 0),
    lineage: countLineage(observations),
    failures: versioned.flatMap((o) =>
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
    ),
  };
}

/**
 * The result of a run the caller interrupted before the runner was called (during a replay's import of
 * its earlier runs, or just before the call): nothing was run and nothing was spent, and the earlier
 * runs already imported stay stored, which the result says.
 */
function interruptedBeforeRunner(
  declaration: RunDeclaration,
  mode: RunMode,
  request: DelegatedRunRequest,
  replayFrom: readonly string[] | undefined,
  replayedFrom: readonly ReplayImport[],
  planned: number,
): DelegatedRun {
  const kept =
    planned === 0
      ? ""
      : replayedFrom.length === 0
        ? `; none of the ${planned} earlier run${planned === 1 ? "" : "s"} the replay draws from had been imported`
        : `; ${replayedFrom.length} of the ${planned} earlier run${planned === 1 ? "" : "s"} the replay draws from ${replayedFrom.length === 1 ? "was" : "were"} imported and stay${replayedFrom.length === 1 ? "s" : ""} stored (${replayedFrom.map((r) => r.location).join(", ")})`;
  const reason = `interrupted before the runner was called: nothing was run and nothing was spent${kept}`;
  const usage: OperationUsage | undefined = declaration.canSpend
    ? { calls: 0, cost: mode === "live" ? { basis: "billed", usd: 0 } : { basis: "not_billed" } }
    : undefined;
  return {
    suite: request.suite,
    mode,
    outcome: "interrupted",
    reason,
    preservation: {
      preserved: false,
      reported: [],
      imported: [],
      statement: `nothing was preserved: the runner was not called${replayedFrom.length === 0 ? "" : `; the earlier runs the replay draws from that were already imported stay stored (${replayedFrom.map((r) => r.location).join(", ")})`}`,
    },
    runs: [],
    attempts: [],
    operation: operationOf(declaration, mode, "interrupted", request.spend?.capUsd, replayFrom, usage),
    usage,
    summary: { ranRunner: false },
    warnings: [],
    replayedFrom: [...replayedFrom],
    report: undefined,
    status: "nothing_preserved",
  };
}

/**
 * Delegates a run to the project's runner through the adapter and records what it captured in the
 * same history as an imported run. The runner is used as it always is (it writes its own native files);
 * Assay does not require it, and the same files imported directly later are the same evidence: same run
 * identity, same digests, so that import stores nothing and adds no execution, repetition, or spend.
 * The imported source record carries the attempt (`source.attempt.operation`, outside the content
 * digest): the mode, how the runner ended, the gate's decision and grounds (for a live run, the cap),
 * the earlier locations a replay drew from, and the usage the adapter reported.
 *
 * `store` is a store, or a `RunStoreSource` for a caller that wants no store created unless something
 * is to be stored: it is opened only when a replay imports its earlier runs or the runner left records.
 *
 * Refuses, by throwing, before the runner is called, and runs nothing: a malformed request
 * (`InvalidRunRequestError`), a restricted project or a gate that says no (`RunDispatchRefusedError`,
 * every reason together), an adapter with no `run` or not the mode (`RunNotOfferedError`,
 * `RunModeNotOfferedError`). These store nothing. A replay then imports the earlier runs it draws
 * from, and a replay source that cannot be taken in (`ReplaySourceError`: its `import` threw, the
 * records it yielded are not acceptable, or the store reports a conflict with evidence already stored)
 * refuses the run too. Every source is read and judged before any is written, so an unreadable or
 * unacceptable source leaves the store as it was; a conflict is found by the store, which keeps both
 * versions, so the sources imported up to it stay stored. The adapter's own refusal (`RunRefusedError`)
 * comes next, before anything is run.
 *
 * **What a replay leaves.** Its earlier runs are imported before the runner is called, so they stay
 * stored whatever happens afterwards (idempotent: records already stored are unchanged). Every error
 * from then on carries them (`replayImported`, each with the store's report), the adapter's refusal of
 * a replay included (`ReplayRefusedError`, with the adapter's own as `cause`); a refusal of any other
 * request is the adapter's `RunRefusedError`, unchanged.
 *
 * **An interrupt before the runner.** The request's `signal` is checked before each replay source is read,
 * before each is written, and once more before the runner is called. If it is aborted the runner is not
 * called: the result is `interrupted`, says nothing was run and nothing was spent (usage zero calls), and
 * `replayedFrom` lists the earlier runs already imported, which stay stored.
 *
 * After the runner was called an error says what is known about spending (`usage`, or `spendUnknown`
 * for a live run that reported none): the runner threw (`RunnerFailedError`), returned something
 * unacceptable (`InvalidRunOutputError`), left files that cannot be imported
 * (`RunEvidenceNotImportedError`), or the store could not take them (`RunNotStoredError`). None of the
 * runner's own records are stored then.
 *
 * An unfinished run keeps what the adapter reports as captured when its capture is incremental. When
 * it is end-of-run only, an unfinished run preserves nothing and the result says so. The runner's own
 * word on how it ended is `outcome`; what the stored records say is in `runs`.
 */
export async function run(
  store: Store | RunStoreSource,
  adapter: Adapter,
  request: DelegatedRunRequest,
): Promise<DelegatedRun> {
  const source: RunStoreSource =
    "importRecords" in store ? { project: store.project, existing: store, open: () => store } : store;
  let opened: Store | undefined;
  const storeOf = (): Store => (opened ??= source.open());

  // The destinations the project enabled in its store count whether or not the caller names them.
  const enabled = source.existing?.destinations().map((d) => d.destination) ?? [];
  const pre = preflightRun(
    source.project,
    adapter,
    { ...request, optedInDestinations: [...new Set([...enabled, ...(request.optedInDestinations ?? [])])] },
    source.existing?.checkAccess("assess") ?? { allowed: true },
  );
  const { declaration, mode } = pre;
  const { capture } = adapter.capabilities;

  // A replay's links to the observations it replays resolve only against stored evidence, so the
  // earlier runs are imported first (a no-op when they are already stored), before anything is run.
  // They are read and judged all together first, so a source that cannot be taken in leaves the store
  // as it was; only then are they written, which the store reports on one by one.
  const replayedFrom: ReplayImport[] = [];
  const replaySources: { location: string; sourceVersion: string; records: AnyRecord[] }[] = [];
  const replayLocations = pre.request.replayFrom ?? [];
  // The caller's interrupt is honored between the steps that come before the runner: a first interrupt
  // while a replay's earlier runs are being imported must not start the runner with a signal that is
  // already aborted. What was imported stays stored; the result says so.
  const interrupted = (): DelegatedRun =>
    interruptedBeforeRunner(
      declaration,
      mode,
      request,
      pre.request.replayFrom,
      replayedFrom,
      replayLocations.length,
    );
  for (const location of replayLocations) {
    if (request.signal?.aborted === true) return interrupted();
    const read = await readLocation(adapter, {
      project: source.project,
      location,
      importedAt: request.ranAt,
    });
    if (!read.ok) throw new ReplaySourceError(location, read);
    replaySources.push({ location, sourceVersion: read.sourceVersion, records: read.records });
  }
  for (const { location, sourceVersion, records } of replaySources) {
    if (request.signal?.aborted === true) return interrupted();
    let report: ImportReport;
    try {
      report = storeOf().importRecords(records);
    } catch (error) {
      throw new ReplaySourceError(
        location,
        { problems: [`the store could not take it: ${errorMessage(error)}`], cause: error },
        replayedFrom,
      );
    }
    replayedFrom.push({ location, sourceVersion, report });
    if (report.conflicts > 0) {
      throw new ReplaySourceError(
        location,
        {
          problems: [
            `${report.conflicts} of its records differ from evidence already stored under the same identity; both versions are kept, and a replay of it would not say which one it replays`,
          ],
          conflicts: report.conflicts,
        },
        replayedFrom,
      );
    }
  }

  if (request.signal?.aborted === true) return interrupted();

  let output: unknown;
  try {
    output = await (adapter.run as NonNullable<Adapter["run"]>).call(adapter, pre.request);
  } catch (error) {
    if (isRunRefused(error)) {
      throw mode === "replay" ? new ReplayRefusedError(error, replayedFrom) : error;
    }
    throw new RunnerFailedError(adapter.name, mode, request.output, error, replayedFrom);
  }
  const know = { ...spendKnowledge(output, mode), replayImported: replayedFrom };
  const parsed = parseRunOutput(pre.request, declaration, capture, output);
  if (!parsed.ok) {
    throw new InvalidRunOutputError(adapter.name, parsed.problems, know);
  }

  const operation = operationOf(
    declaration,
    mode,
    parsed.outcome,
    pre.request.capUsd,
    pre.request.replayFrom,
    parsed.usage,
  );

  // The adapter's own `import` reads each location the runner reported, as `assay import` would.
  const records: AnyRecord[] = [];
  const attempts: RecordId<"source">[] = [];
  const locationOfRun = new Map<string, { run: RunRecord; location: string }>();
  for (const location of parsed.importable) {
    const read = await readLocation(
      adapter,
      { project: source.project, location, importedAt: request.ranAt },
      mode,
    );
    if (!read.ok) {
      throw new RunEvidenceNotImportedError(
        adapter.name,
        read.problems,
        { location, ...(read.cause === undefined ? {} : { cause: read.cause }) },
        { ...know, locations: parsed.locations },
      );
    }
    // The attempt goes on the source record; `attempt` is outside the content digest, so the record's
    // id is the one a plain import of the same files yields.
    for (const record of read.records) {
      if (record.kind === "source") {
        const marked: SourceRecord = { ...record, attempt: { ...record.attempt, operation } };
        attempts.push(recordId(marked));
        records.push(marked);
      } else {
        records.push(record);
        if (record.kind === "run") locationOfRun.set(recordId(record), { run: record, location });
      }
    }
  }

  let report: ImportReport | undefined;
  if (records.length > 0) {
    try {
      report = storeOf().importRecords(records);
    } catch (error) {
      throw new RunNotStoredError(adapter.name, error, { ...know, locations: parsed.locations });
    }
  }

  const runs = [...locationOfRun.values()].flatMap(({ run: record, location }) => {
    const evidence = evidenceOf(storeOf(), record, location);
    return evidence === undefined ? [] : [evidence];
  });
  const warnings = [...pre.warnings, ...parsed.warnings, ...parsed.notes];
  for (const evidence of runs) {
    const says = evidence.completion;
    if (says.state === "known" && (says.value === "completed") !== (parsed.outcome === "completed")) {
      warnings.push(
        `the runner reported ${parsed.outcome}, but the stored record of run ${evidence.key.runId} says ${says.value}`,
      );
    }
  }
  if (
    request.runId !== undefined &&
    parsed.importable.length > 0 &&
    !runs.some((r) => r.key.runId === request.runId)
  ) {
    warnings.push(`the run id ${request.runId} was asked for, but no imported run has it`);
  }

  const conflicts = report?.conflicts ?? 0;
  return {
    suite: request.suite,
    mode,
    outcome: parsed.outcome,
    reason: parsed.reason,
    preservation: preservationOf(parsed.outcome, capture, parsed.locations, parsed.importable),
    runs,
    attempts,
    operation,
    usage: parsed.usage,
    summary: parsed.summary,
    warnings,
    replayedFrom,
    report,
    status:
      report === undefined
        ? "nothing_preserved"
        : conflicts > 0
          ? "conflicts"
          : report.stored === 0
            ? "already_present"
            : "stored",
  };
}
