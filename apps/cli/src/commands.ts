import { BasisNotFoundError, DispatchRefusedError, requireRescorePermitted, rescore } from "@assay/assess";
import { SelectionNotReadError, compare } from "@assay/compare";
import { run } from "@assay/run";
import type { DelegatedRunRequest, RunStoreSource } from "@assay/run";
import {
  emptyControls,
  emptyListing,
  inspectAssessment,
  inspectAssessmentEvidence,
  inspectObservation,
  inspectRun,
  listProject,
  projectControls,
  resolveEvidenceSubject,
  resolveSubject,
  summarizeImport,
} from "@assay/inspect";
import type { AssessmentRecord, Json, RecordId } from "@assay/records";
import { resolve } from "node:path";
import type { Selection, Store } from "@assay/store";
import { CliError, EXIT, errorEnvelope } from "./errors";
import { DEFAULT_CASES, formatComparison } from "./format-compare";
import { controlsLines } from "./format-data";
import { formatAssessment, formatImport, formatListing, formatObservation, formatRun } from "./format";
import { formatRescore } from "./format-rescore";
import { formatDelegatedRun } from "./format-run";
import type { RunView } from "./format-run";
import type { RescoreView, ScorerView } from "./format-rescore";
import type { Io } from "./io";
import {
  context,
  openExisting,
  openExistingForWrite,
  openExistingOrOlder,
  openOwn,
  printJson,
} from "./context";
import type { DataOptions } from "./data-commands";
import { loadAdapter, runLocation, sourceLocation } from "./project";
import { guardAssess, parseCap, parseEvaluator, parseSettings, parseSpend } from "./rescore-options";

// One function per command. Each reads its options, finds the project, calls the libraries, and
// prints. The rules (identity, conflicts, access, verification, counting) are all in the libraries.

export interface Options extends DataOptions {
  readonly arm: string | undefined;
  readonly artifacts: boolean;
  readonly members: boolean;
  readonly trials: boolean;
  readonly baseline: string | undefined;
  readonly candidate: string | undefined;
  readonly select: readonly string[];
  readonly cases: string | undefined;
  readonly label: string | undefined;
  readonly evaluator: string | undefined;
  readonly settings: string | undefined;
  readonly authorizeSpend: boolean;
  readonly spendCap: string | undefined;
  readonly mode: string | undefined;
  readonly replayFrom: readonly string[];
  readonly runId: string | undefined;
  readonly output: string | undefined;
  readonly runOptions: string | undefined;
}

export async function importCommand(io: Io, options: Options, source: string): Promise<number> {
  const ctx = context(io, options);
  // The adapter and the source are checked before the store is touched, so a refusal leaves no store behind.
  const adapter = await loadAdapter(ctx.project);
  const location = sourceLocation(io, ctx.project, source);
  const output = await adapter.import({
    project: ctx.project.config.project,
    location,
    importedAt: io.now().toISOString(),
  });
  const store = openOwn(ctx);
  try {
    const summary = summarizeImport(store.importRecords(output.records));
    if (options.json) {
      printJson(io, {
        project: store.project,
        store: store.path,
        adapter: { name: adapter.name, version: adapter.version, system: adapter.system },
        location,
        sourceVersion: output.sourceVersion,
        ...summary,
      });
    } else {
      io.stdout(
        formatImport(summary, {
          project: store.project,
          system: adapter.system,
          sourceVersion: output.sourceVersion,
          location,
          store: store.path,
        }),
      );
    }
    return summary.conflicts > 0 ? EXIT.conflicts : 0;
  } finally {
    store.close();
  }
}

export async function listCommand(io: Io, options: Options): Promise<number> {
  const ctx = context(io, options);
  const store = openExisting(ctx);
  try {
    const listing = store === undefined ? emptyListing(ctx.project.config.project) : listProject(store);
    const controls = store === undefined ? emptyControls(ctx.project.config.project) : projectControls(store);
    if (options.json)
      printJson(io, { store: { path: ctx.storePath, exists: store !== undefined }, controls, ...listing });
    else
      io.stdout(
        formatListing(listing, { path: ctx.storePath, exists: store !== undefined }, controlsLines(controls)),
      );
    return 0;
  } finally {
    store?.close();
  }
}

/** The flags `show` takes for each kind of subject, besides the global ones. */
const SHOW_FLAGS = {
  run: ["arm", "trials", "members", "artifacts"],
  assessment: ["members", "artifacts"],
  observation: ["artifacts"],
} as const;

function refuseInapplicable(options: Options, kind: keyof typeof SHOW_FLAGS): void {
  const given = SHOW_FLAGS.run.filter((flag) => (flag === "arm" ? options.arm !== undefined : options[flag]));
  const valid: readonly string[] = SHOW_FLAGS[kind];
  const refused = given.filter((flag) => !valid.includes(flag));
  if (refused.length === 0) return;
  const named = (flags: readonly string[]) => flags.map((flag) => `--${flag}`).join(", ");
  throw new CliError(
    EXIT.usage,
    `${named(refused)} ${refused.length === 1 ? "does" : "do"} not apply to an ${kind}`,
    `\`show\` of an ${kind} takes ${named(valid)}`,
  );
}

export async function showCommand(io: Io, options: Options, what: string): Promise<number> {
  const ctx = context(io, options);
  const store = openExisting(ctx);
  if (store === undefined) {
    throw new CliError(
      EXIT.notFound,
      `nothing to show: project ${ctx.project.config.project} has no store at ${ctx.storePath}`,
      "import a source first with `assay import`",
    );
  }
  try {
    const subject = resolveEvidenceSubject(store, what);
    refuseInapplicable(options, subject.kind);
    if (subject.kind === "assessment") {
      const detail = await inspectAssessmentEvidence(store, subject.id);
      if (options.json) printJson(io, detail);
      else io.stdout(formatAssessment(detail, options));
      return 0;
    }
    if (subject.kind === "observation") {
      const detail = await inspectObservation(store, subject.id);
      if (options.json) printJson(io, detail);
      else io.stdout(formatObservation(detail, options));
      return 0;
    }
    const report = await inspectRun(store, subject.ref, {
      ...(options.arm === undefined ? {} : { armId: options.arm }),
      ...(subject.select === undefined ? {} : { select: subject.select }),
    });
    if (options.json) printJson(io, report);
    else
      io.stdout(
        formatRun(report, { artifacts: options.artifacts, members: options.members, trials: options.trials }),
      );
    return 0;
  } finally {
    store.close();
  }
}

/** `--cases`: a count of changed cases to list, or `all`. */
function caseLimit(text: string | undefined): number | null {
  if (text === undefined) return DEFAULT_CASES;
  if (text === "all") return null;
  if (!/^[0-9]+$/.test(text)) {
    throw new CliError(EXIT.usage, `--cases takes a number or "all", not ${JSON.stringify(text)}`);
  }
  return Number(text);
}

/** Resolves what `--baseline` or `--candidate` names to one stored assessment version. */
function assessmentArgument(store: Store, flag: string, text: string): RecordId<"assessment"> {
  const subject = resolveSubject(store, text);
  if (subject.kind !== "assessment") {
    throw new CliError(
      EXIT.notFound,
      `--${flag} ${JSON.stringify(text)} names a run, not an assessment`,
      "name an assessment by its record id as printed by `assay list`",
    );
  }
  return subject.id;
}

/** The refusal for a selection the comparison does not read: the same words whatever the record. */
function unreadSelection(identities: readonly string[]): CliError {
  return new CliError(
    EXIT.usage,
    `--select names a record this comparison does not read (${identities.join(", ")})`,
    "select a stored version of a run or an observation of the two assessments being compared",
  );
}

/**
 * Turns `--select <record-id>` values (exact ids of stored versions of a run or an observation) into
 * the store's selection. An evaluation is always read at the version its assessment names, so it is
 * refused like any other record the comparison does not read.
 */
function selectionArguments(store: Store, ids: readonly string[]): Selection | undefined {
  if (ids.length === 0) return undefined;
  const selection: Record<string, RecordId> = {};
  for (const id of ids) {
    const found = store.getVersion(id as RecordId);
    if (found === undefined) {
      throw new CliError(EXIT.notFound, `--select ${JSON.stringify(id)} is not a stored record version`);
    }
    if (found.record.kind === "evaluation") throw unreadSelection([found.identity]);
    if (found.record.kind !== "run" && found.record.kind !== "observation") {
      throw new CliError(
        EXIT.usage,
        `--select ${JSON.stringify(id)} is ${found.record.kind === "assessment" ? "an assessment" : `a ${found.record.kind}`} record; select a stored version of a run or an observation (assessments are named by --baseline and --candidate)`,
      );
    }
    const earlier = selection[found.identity];
    if (earlier !== undefined && earlier !== id) {
      throw new CliError(EXIT.usage, `--select names two versions of ${found.identity}`);
    }
    selection[found.identity] = id as RecordId;
  }
  return selection;
}

export async function compareCommand(io: Io, options: Options): Promise<number> {
  if (options.baseline === undefined || options.candidate === undefined) {
    throw new CliError(
      EXIT.usage,
      "compare needs both sides: --baseline <assessment-id> --candidate <assessment-id>",
      "assessment ids are printed by `assay list`",
    );
  }
  const limit = caseLimit(options.cases);
  const ctx = context(io, options);
  const store = openExisting(ctx);
  if (store === undefined) {
    throw new CliError(
      EXIT.notFound,
      `nothing to compare: project ${ctx.project.config.project} has no store at ${ctx.storePath}`,
      "import a source first with `assay import`",
    );
  }
  try {
    store.requireAccess("inspect");
    const baseline = assessmentArgument(store, "baseline", options.baseline);
    const candidate = assessmentArgument(store, "candidate", options.candidate);
    const select = selectionArguments(store, options.select);
    // No policy: a policy is a library input, and the CLI has no loader for one.
    let report: ReturnType<typeof compare>;
    try {
      report = compare(store, baseline, candidate, select === undefined ? {} : { select });
    } catch (error) {
      if (error instanceof SelectionNotReadError) throw unreadSelection(error.identities);
      throw error;
    }
    if (options.json) printJson(io, report);
    else io.stdout(formatComparison(report, { cases: limit }));
    return 0;
  } finally {
    store.close();
  }
}

/** What the stored assessment says about its scorer's working tree, under `settings.scorer`. */
function scorerView(record: AssessmentRecord): ScorerView {
  const settings = record.settings;
  const scorer =
    typeof settings === "object" && settings !== null && !Array.isArray(settings)
      ? settings.scorer
      : undefined;
  const object = typeof scorer === "object" && scorer !== null && !Array.isArray(scorer) ? scorer : {};
  return {
    commit: typeof object.commit === "string" ? object.commit : null,
    dirty: typeof object.dirty === "boolean" ? object.dirty : null,
    changedPaths: Array.isArray(object.changedPaths)
      ? object.changedPaths.filter((p): p is string => typeof p === "string")
      : [],
  };
}

/**
 * What to report when the adapter could not be loaded. The evidence's protocol is still read first: a
 * protocol that forbids a generic rescore is the stronger fact, and the person should learn it rather
 * than a fault in the adapter module that fixing would not have let the rescore through. That holds
 * for every kind of load failure (not found, would not load, invalid, incompatible), so it is not
 * narrowed by what failed. Only a refusal (`DispatchRefusedError`) or an assessment that is not stored
 * (`BasisNotFoundError`) replaces the load failure; anything else that goes wrong while looking (a
 * store that cannot be read, say) says nothing about the evidence, so the load failure, which is what
 * the person asked about, is reported as it was.
 */
export function loadFailureOrRefusal(
  store: Store,
  assessment: RecordId<"assessment">,
  loadFailure: unknown,
): unknown {
  try {
    requireRescorePermitted(store, { assessment });
  } catch (refusal) {
    if (refusal instanceof DispatchRefusedError || refusal instanceof BasisNotFoundError) return refusal;
  }
  return loadFailure;
}

export async function rescoreCommand(io: Io, options: Options, assessment: string): Promise<number> {
  // Everything that can be wrong with the command line is settled before the project or the store is read.
  if (options.label === undefined || options.label.trim() === "") {
    throw new CliError(
      EXIT.usage,
      "rescore needs a label for the new assessment: --label <text>",
      "the label is part of the new assessment's identity; the same label with the same result is a no-op",
    );
  }
  if (options.evaluator === undefined) {
    throw new CliError(
      EXIT.usage,
      "rescore needs the scorer to ask the adapter for: --evaluator <id> or <id>@<revision>",
    );
  }
  const evaluator = parseEvaluator(options.evaluator);
  const settings = parseSettings(io, options.settings);
  const spend = parseSpend(options.authorizeSpend, options.spendCap);

  const ctx = context(io, options);
  // A rescore writes an assessment, so it is the point at which an older store is upgraded; a
  // restricted project is refused first, before that upgrade.
  const store = openExistingForWrite(ctx, "assess");
  if (store === undefined) {
    throw new CliError(
      EXIT.notFound,
      `nothing to rescore: project ${ctx.project.config.project} has no store at ${ctx.storePath}`,
      "import a source first with `assay import`",
    );
  }
  try {
    // A restricted project is refused before the adapter module is loaded or any evidence is read.
    store.requireAccess("assess");
    const subject = resolveSubject(store, assessment);
    if (subject.kind !== "assessment") {
      throw new CliError(
        EXIT.notFound,
        `${JSON.stringify(assessment)} names a run, not an assessment`,
        "name the assessment to rescore by its record id as printed by `assay list`",
      );
    }
    // The adapter is loaded before the library judges the protocol, because the gate reports every
    // reason together, including those that depend on what the adapter declares.
    let adapter: Awaited<ReturnType<typeof loadAdapter>>;
    try {
      adapter = await loadAdapter(ctx.project);
    } catch (loadFailure) {
      throw loadFailureOrRefusal(store, subject.id, loadFailure);
    }
    // The clock is read here and nowhere else; the library takes the time as given. The hosted
    // destinations the project opted into are held in its store, which the library reads itself; the
    // CLI names none for this call alone.
    const assessedAt = io.now().toISOString();
    const outcome = await rescore(store, guardAssess(adapter), {
      assessment: subject.id,
      label: options.label,
      assessedAt,
      evaluator,
      settings,
      ...(spend === undefined ? {} : { spend }),
    });

    const made = store.getVersion(outcome.assessment)?.record as AssessmentRecord;
    const records = summarizeImport(outcome.report);
    const view: RescoreView = {
      project: store.project,
      store: store.path,
      adapter: { name: adapter.name, version: adapter.version, system: adapter.system },
      assessedAt,
      basis: inspectAssessment(store, outcome.basis).assessment,
      assessment: {
        ...inspectAssessment(store, outcome.assessment).assessment,
        scorer: scorerView(made),
        settings: made.settings as Json,
      },
      attempt: outcome.attempt,
      operation: outcome.operation,
      evaluations: outcome.evaluations,
      status: records.conflicts > 0 ? "conflicts" : records.stored === 0 ? "already_present" : "stored",
      records,
    };
    if (options.json) printJson(io, view);
    else io.stdout(formatRescore(view));
    return records.conflicts > 0 ? EXIT.conflicts : 0;
  } finally {
    store.close();
  }
}

/** The real process's interrupt and exit, for the default `Io` that gives none. */
const processSignals: NonNullable<Io["signals"]> = {
  subscribe: (handler) => {
    process.on("SIGINT", handler);
    return () => {
      process.off("SIGINT", handler);
    };
  },
  exit: (code) => process.exit(code),
};

/** What is known when a second interrupt ends the process before the run's result is. */
function interruptedTwice(
  mode: string,
  stores: { readonly touched: boolean },
  output: string | undefined,
): CliError {
  const spend =
    mode === "live"
      ? "UNKNOWN, not zero: the runner was dispatched live and had reported no usage when the process ended; check the provider's own records"
      : `none: a ${mode} run cannot spend`;
  const kept = stores.touched
    ? `the store was in use: what had been imported before the interrupt stays (each import is atomic; \`assay list\` shows what is there)${mode === "replay" ? ", and the earlier runs named in --replay-from are imported before the runner starts" : ""}`
    : "nothing was stored";
  return new CliError(
    EXIT.interrupted,
    `interrupted twice: the process ended without waiting for the run's result. outcome: interrupted; usage: not reported (the runner reports it only when it returns); spend: ${spend}; ${kept}.`,
    `any files the runner wrote are where it writes them${output === undefined ? "" : ` (under ${output})`} and were not imported; \`assay import\` can read them.`,
    {
      details: {
        outcome: "interrupted",
        mode,
        usage: null,
        spendUnknown: mode === "live",
        storeInUse: stores.touched,
      },
    },
  );
}

/**
 * Delegates a run to the project's runner through the adapter and takes what it wrote into the
 * history. The command line, a restricted project, the adapter's declaration, and the dispatch gate
 * are judged before the runner is called. The store is created only when something is about to be
 * stored (the earlier runs a replay draws from, or the files the runner left), so a refusal by the
 * adapter, a crash, or a run that preserved nothing leaves no store behind (and an older store as it
 * was; it is upgraded when something is first stored); a replay imports its
 * earlier runs first, and they stay if the run then fails, which the error says.
 */
export async function runCommand(io: Io, options: Options, suite: string): Promise<number> {
  if (options.mode === undefined) {
    throw new CliError(
      EXIT.usage,
      "run needs a mode: --mode mock, --mode replay, or --mode live",
      "only a live run can spend money, and it needs --authorize-spend and --spend-cap <usd>",
    );
  }
  const runOptions = parseSettings(io, options.runOptions, "--options");
  const capUsd = parseCap(options.spendCap);
  const spend =
    options.authorizeSpend || capUsd !== undefined
      ? { authorized: options.authorizeSpend, ...(capUsd === undefined ? {} : { capUsd }) }
      : undefined;

  const ctx = context(io, options);
  const existing = openExistingOrOlder(ctx, "assess");
  let created: Store | undefined;
  let touched = false;
  const closed = new Set<Store>();
  const closeStores = (): void => {
    for (const store of [existing, created]) {
      if (store !== undefined && !closed.has(store)) {
        closed.add(store);
        store.close();
      }
    }
  };
  const source: RunStoreSource = {
    project: ctx.project.config.project,
    existing,
    open: () => {
      touched = true;
      if (existing !== undefined) return existing;
      created ??= openOwn(ctx);
      return created;
    },
  };
  const signals = io.signals ?? processSignals;
  let unsubscribe: (() => void) | undefined;
  try {
    // A restricted project is refused before the adapter module is loaded or anything is run.
    existing?.requireAccess("assess");
    const adapter = await loadAdapter(ctx.project);
    const ranAt = io.now().toISOString();
    const output = options.output === undefined ? undefined : resolve(io.cwd, options.output);
    const request: DelegatedRunRequest = {
      suite,
      mode: options.mode,
      ranAt,
      options: runOptions,
      ...(options.runId === undefined ? {} : { runId: options.runId }),
      ...(output === undefined ? {} : { output }),
      ...(options.replayFrom.length === 0
        ? {}
        : { replayFrom: options.replayFrom.map((r) => runLocation(io, ctx.project, r)) }),
      ...(spend === undefined ? {} : { spend }),
    };

    // An interrupt stops the runner through the request's signal; the runner keeps what it captured
    // and the run is reported as interrupted. A second interrupt cannot wait for the runner: it
    // closes the store, says what is known (the outcome, that no usage was reported and so a live
    // run's spend is unknown, what was stored), and ends the process.
    const controller = new AbortController();
    let interrupts = 0;
    const onInterrupt = (): void => {
      interrupts += 1;
      if (interrupts === 1) {
        controller.abort();
        return;
      }
      closeStores();
      const known = interruptedTwice(request.mode, { touched }, output);
      if (options.json) io.stderr(`${JSON.stringify(errorEnvelope(known))}\n`);
      else io.stderr(`assay: ${known.message}\n  ${known.hint}\n`);
      signals.exit(EXIT.interrupted);
    };
    unsubscribe = signals.subscribe(onInterrupt);
    const result = await run(source, adapter, { ...request, signal: controller.signal });
    unsubscribe();
    unsubscribe = undefined;

    const opened = existing ?? created;
    const view: RunView = {
      project: ctx.project.config.project,
      store: opened?.path ?? null,
      adapter: { name: adapter.name, version: adapter.version, system: adapter.system },
      ranAt,
      suite: result.suite,
      mode: result.mode,
      outcome: result.outcome,
      reason: result.reason ?? null,
      status: result.status,
      preservation: result.preservation,
      runs: result.runs,
      attempts: result.attempts,
      operation: result.operation,
      usage: result.usage ?? null,
      summary: result.summary,
      warnings: result.warnings,
      replayedFrom: result.replayedFrom.map((r) => ({
        location: r.location,
        sourceVersion: r.sourceVersion,
        records: summarizeImport(r.report),
      })),
      records: result.report === undefined ? null : summarizeImport(result.report),
    };
    if (options.json) printJson(io, view);
    else io.stdout(formatDelegatedRun(view));
    if (result.outcome !== "completed") return EXIT.incomplete;
    return view.records !== null && view.records.conflicts > 0 ? EXIT.conflicts : 0;
  } finally {
    unsubscribe?.();
    closeStores();
  }
}

export async function restrictCommand(io: Io, options: Options): Promise<number> {
  if (options.reason === undefined || options.reason.trim() === "") {
    throw new CliError(EXIT.usage, "restrict needs a reason: assay restrict --reason <text>");
  }
  const ctx = context(io, options);
  const store = openOwn(ctx);
  try {
    store.restrict(options.reason);
    const restriction = store.restriction();
    if (options.json) printJson(io, { project: store.project, restricted: true, ...restriction });
    else {
      io.stdout(
        `project ${store.project} is now access-restricted: ${restriction?.reason ?? options.reason}\n` +
          "list, show, compare, rescore, run, and export refuse to touch its evidence until the restriction is lifted (assay unrestrict)\n",
      );
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function unrestrictCommand(io: Io, options: Options): Promise<number> {
  const ctx = context(io, options);
  // A command that writes: a store from an older Assay is upgraded in place rather than refused.
  const store = openExistingForWrite(ctx);
  try {
    const was = store?.restriction();
    store?.lift();
    if (options.json)
      printJson(io, {
        project: ctx.project.config.project,
        restricted: false,
        wasRestricted: was !== undefined,
      });
    else {
      io.stdout(
        was === undefined
          ? `project ${ctx.project.config.project} was not restricted\n`
          : `project ${ctx.project.config.project} is no longer access-restricted (it was: ${was.reason})\n`,
      );
    }
    return 0;
  } finally {
    store?.close();
  }
}
