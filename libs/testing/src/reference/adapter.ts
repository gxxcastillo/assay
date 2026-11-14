import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { referenceFile } from "@assay/artifacts";
import {
  CONTRACT_VERSION,
  SourceFormatError,
  defineAdapter,
  requireSupportedSourceVersion,
} from "@assay/adapter-contract";
import type { Adapter, ImportOutput, ImportRequest } from "@assay/adapter-contract";
import { SCHEMA_VERSIONS, digestJson, identityKey, known, missing, recordId } from "@assay/records";
import type {
  AnyRecord,
  ArtifactRecord,
  AssessmentRecord,
  Call,
  Cost,
  CriterionResult,
  Digest,
  EvaluationRecord,
  Evaluator,
  Json,
  Metric,
  ObservationRecord,
  RecordId,
  RunRecord,
  SourceRecord,
  Warning,
} from "@assay/records";
import { assessSource } from "./assess";
import { runSource } from "./run";
import { FORMAT_VERSION, LEGACY_VERSION, SOURCE_SYSTEM } from "./format";
import { METRICS, METRIC_FIELDS, populationMetrics } from "./metrics";

// The reference adapter: reads the reference source format (see ./format) and yields Assay records.
// It exists to be run by the conformance suite and by Assay's own tests, and it shows the pieces an
// adapter in a consuming repository has to get right:
//
// - trials are named by (run, arm, scenario, repetition); the source's generated trial id is only used
//   to join its logs and appears in no record;
// - the trial lifecycle log is folded by trial id, the last line winning;
// - call logs are folded (an intent, then an optional outcome patch) before origin, status, and cost
//   are read; a dispatched call with no outcome is `unknown`, and its cost is unknown, not zero;
// - an amendment supersedes the evaluation it amends, and a reviewed population holds the latest
//   amendment for each trial and carries the original forward where there is none;
// - the run header's commit is the scorer attribution, and its sign-off and dirty-tree fields become
//   run warnings;
// - a source with no header is read as a legacy run, with explicit `missing` fields.

const ADAPTER_NAME = "reference";
const ADAPTER_VERSION = "1.0.0";

export const referenceAdapter: Adapter = defineAdapter({
  name: ADAPTER_NAME,
  version: ADAPTER_VERSION,
  contractVersion: CONTRACT_VERSION,
  system: SOURCE_SYSTEM,
  sourceVersions: [String(FORMAT_VERSION), LEGACY_VERSION],
  capabilities: {
    operations: {
      import: { canSpend: false },
      assess: { canSpend: false },
      // A synthetic runner: it writes invented runs in this source format, makes no call and spends
      // nothing, yet it declares what a runner that can make live calls declares and behaves like one
      // (it reports usage, honors the cap it is given, and refuses a live request without one).
      run: { canSpend: true, spendControl: "supported" },
    },
    origins: ["live", "mock", "replay"],
    capture: "incremental",
    scenarioDigestCovers: known(["input"]),
  },
  metrics: METRICS,
  import: importSource,
  assess: assessSource,
  run: runSource,
});

// ---------------------------------------------------------------------------------------------
// Reading the source
// ---------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;

class Reader {
  constructor(readonly location: string) {}

  fail(message: string): SourceFormatError {
    return new SourceFormatError(this.location, message);
  }

  object(value: unknown, where: string): Obj {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw this.fail(`${where} must be a JSON object`);
    }
    return value as Obj;
  }

  text(o: Obj, key: string, where: string): string {
    const value = o[key];
    if (typeof value !== "string" || value.trim() === "")
      throw this.fail(`${where}: "${key}" must be a non-blank string`);
    return value;
  }

  optionalText(o: Obj, key: string, where: string): string | undefined {
    return o[key] === undefined || o[key] === null ? undefined : this.text(o, key, where);
  }

  int(o: Obj, key: string, where: string): number {
    const value = o[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw this.fail(`${where}: "${key}" must be a non-negative integer`);
    }
    return value;
  }

  list(o: Obj, key: string, where: string): unknown[] {
    const value = o[key];
    if (!Array.isArray(value)) throw this.fail(`${where}: "${key}" must be a list`);
    return value;
  }

  async json(files: SourceFiles, path: string): Promise<unknown> {
    try {
      return JSON.parse(await readFile(files.absolute(path), "utf8"));
    } catch (error) {
      throw this.fail(`${path} is not valid JSON${error instanceof Error ? ` (${error.message})` : ""}`);
    }
  }

  async lines(files: SourceFiles, path: string): Promise<Obj[]> {
    const text = await readFile(files.absolute(path), "utf8");
    return text
      .split("\n")
      .map((line, index) => ({ line, number: index + 1 }))
      .filter(({ line }) => line.trim() !== "")
      .map(({ line, number }) => {
        try {
          return this.object(JSON.parse(line), `${path} line ${number}`);
        } catch (error) {
          if (error instanceof SourceFormatError) throw error;
          throw this.fail(`${path} line ${number} is not valid JSON`);
        }
      });
  }
}

const EVALUATION_FILE = /^evaluations(?:\.reviewed-\d+)?\.jsonl$/;

class SourceFiles {
  constructor(
    readonly root: string,
    readonly paths: readonly string[],
    readonly digests: ReadonlyMap<string, string>,
  ) {}

  has(path: string): boolean {
    return this.digests.has(path);
  }

  absolute(path: string): string {
    return resolve(this.root, path);
  }

  /**
   * The digest of the source's execution evidence: every file's name and content hash except the
   * evaluation files. A review round or a rescore adds or changes those after the fact; that must not
   * make the source look changed (an evaluation file that changes is caught as a conflict between
   * evaluations).
   */
  get digest() {
    const execution = [...this.digests].filter(([path]) => !EVALUATION_FILE.test(path));
    return digestJson(Object.fromEntries(execution.sort(([a], [b]) => (a < b ? -1 : 1))));
  }
}

async function listFiles(root: string, reader: Reader): Promise<SourceFiles> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true });
  } catch {
    throw reader.fail("the location is not a readable directory");
  }
  const paths: string[] = [];
  const digests = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = relative(root, resolve(entry.parentPath, entry.name)).split(sep).join("/");
    paths.push(path);
    digests.set(
      path,
      createHash("sha256")
        .update(await readFile(resolve(entry.parentPath, entry.name)))
        .digest("hex"),
    );
  }
  return new SourceFiles(root, paths.sort(), digests);
}

// ---------------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------------

async function importSource(request: ImportRequest): Promise<ImportOutput> {
  const location = resolve(request.location);
  const reader = new Reader(location);
  const files = await listFiles(location, reader);

  if (files.has("run.json")) {
    const header = reader.object(await reader.json(files, "run.json"), "run.json");
    // The version is checked before anything else in the source is interpreted.
    const version = requireSupportedSourceVersion(
      referenceAdapter,
      header.formatVersion as number | undefined,
    );
    return { sourceVersion: version, records: await importRun(request, reader, files, header) };
  }
  if (files.has("results.json")) {
    requireSupportedSourceVersion(referenceAdapter, LEGACY_VERSION);
    return { sourceVersion: LEGACY_VERSION, records: await importLegacy(request, reader, files) };
  }
  throw reader.fail("neither run.json nor results.json is present, so this is not a run directory");
}

function sourceRecord(
  request: ImportRequest,
  location: string,
  sourceId: string,
  files: SourceFiles,
): SourceRecord {
  return {
    kind: "source",
    schemaVersion: SCHEMA_VERSIONS.source,
    project: request.project,
    system: SOURCE_SYSTEM,
    sourceId,
    contentDigest: files.digest,
    locator: location,
    attempt: { importedAt: request.importedAt, adapter: { name: ADAPTER_NAME, version: ADAPTER_VERSION } },
  };
}

interface TrialState {
  readonly id: string;
  readonly armId: string;
  readonly scenarioId: string;
  readonly repetition: number;
  state: string;
  error: string | undefined;
}

/** Folds the lifecycle log by trial id, the last line winning. */
async function foldTrials(reader: Reader, files: SourceFiles): Promise<TrialState[]> {
  const byId = new Map<string, TrialState>();
  for (const [index, line] of (await reader.lines(files, "trials.jsonl")).entries()) {
    const where = `trials.jsonl line ${index + 1}`;
    const id = reader.text(line, "id", where);
    const state = reader.text(line, "state", where);
    if (!["queued", "running", "completed", "failed", "skipped"].includes(state)) {
      throw reader.fail(`${where}: unknown trial state ${JSON.stringify(state)}`);
    }
    const error = reader.optionalText(line, "error", where);
    const trial = byId.get(id);
    if (trial === undefined) {
      byId.set(id, {
        id,
        armId: reader.text(line, "armId", where),
        scenarioId: reader.text(line, "scenarioId", where),
        repetition: reader.int(line, "repetition", where),
        state,
        error,
      });
    } else {
      trial.state = state;
      trial.error = error;
    }
  }
  return [...byId.values()];
}

interface FoldedCall {
  readonly trialId: string;
  readonly origin: "live" | "mock" | "replay";
  outcome: Obj | undefined;
}

/** Folds the call log: each call is an intent line that an optional outcome line patches. */
async function foldCalls(reader: Reader, files: SourceFiles): Promise<Map<string, FoldedCall[]>> {
  const byId = new Map<string, FoldedCall>();
  const perTrial = new Map<string, FoldedCall[]>();
  for (const [index, line] of (await reader.lines(files, "calls.jsonl")).entries()) {
    const where = `calls.jsonl line ${index + 1}`;
    const id = reader.text(line, "id", where);
    const type = reader.text(line, "type", where);
    if (type === "intent") {
      const trialId = reader.text(line, "trialId", where);
      const origin = reader.text(line, "origin", where);
      if (origin !== "live" && origin !== "mock" && origin !== "replay") {
        throw reader.fail(
          `${where}: origin ${JSON.stringify(origin)} is not supported by this adapter (live, mock, replay)`,
        );
      }
      const call: FoldedCall = { trialId, origin, outcome: undefined };
      byId.set(id, call);
      perTrial.set(trialId, [...(perTrial.get(trialId) ?? []), call]);
    } else if (type === "outcome") {
      const call = byId.get(id);
      if (call === undefined)
        throw reader.fail(`${where}: an outcome for call ${JSON.stringify(id)} has no intent`);
      call.outcome = line;
    } else {
      throw reader.fail(`${where}: unknown line type ${JSON.stringify(type)}`);
    }
  }
  return perTrial;
}

function callRecord(reader: Reader, sequence: number, call: FoldedCall): Call {
  const { outcome } = call;
  const status = outcome === undefined ? "unknown" : reader.text(outcome, "status", "a call outcome");
  if (status !== "succeeded" && status !== "failed" && status !== "unknown") {
    throw reader.fail(`call outcome status ${JSON.stringify(status)} is unknown`);
  }
  let cost: Cost;
  if (call.origin !== "live") cost = { basis: "not_billed" };
  else if (outcome === undefined)
    cost = { basis: "unknown", reason: "the call was dispatched and its outcome was never recorded" };
  else if (typeof outcome.usd === "number") cost = { basis: "billed", usd: outcome.usd };
  else cost = { basis: "unknown", reason: "the call's outcome reports no cost" };

  const input = outcome?.inputTokens;
  const output = outcome?.outputTokens;
  const error = outcome === undefined ? undefined : reader.optionalText(outcome, "error", "a call outcome");
  return {
    sequence,
    origin: call.origin,
    status,
    cost,
    ...(typeof input === "number" || typeof output === "number"
      ? {
          usage: {
            ...(typeof input === "number" ? { inputTokens: input } : {}),
            ...(typeof output === "number" ? { outputTokens: output } : {}),
          },
        }
      : {}),
    ...(error === undefined ? {} : { error }),
  };
}

const OBSERVATION_OUTCOME: Record<string, ObservationRecord["outcome"]> = {
  completed: "completed",
  failed: "failed",
  skipped: "skipped",
  queued: "interrupted",
  running: "interrupted",
};

interface Header {
  readonly runId: string;
  readonly suite: string;
  readonly mode: string;
  readonly replayFrom: readonly string[];
  readonly capUsd: number | undefined;
  readonly question: string | undefined;
  readonly startedAt: string;
  readonly endedAt: string | undefined;
  readonly dataset: Obj | undefined;
  readonly repetitions: number;
  readonly arms: { id: string; label: string | undefined; config: unknown }[];
  readonly scenarios: Map<string, string>;
  readonly bankReview: Obj | undefined;
  readonly git: { commit: string; dirty: boolean; changedPaths: string[] } | undefined;
}

function parseHeader(reader: Reader, raw: Obj): Header {
  const where = "run.json";
  const mode = reader.text(raw, "mode", where);
  if (mode !== "live" && mode !== "mock" && mode !== "replay")
    throw reader.fail(`run.json: mode ${JSON.stringify(mode)} must be live, mock or replay`);
  const scenarios = new Map<string, string>();
  for (const entry of reader.list(raw, "scenarios", where)) {
    const o = reader.object(entry, "run.json scenario");
    scenarios.set(reader.text(o, "id", "run.json scenario"), reader.text(o, "digest", "run.json scenario"));
  }
  const arms = reader.list(raw, "arms", where).map((entry) => {
    const o = reader.object(entry, "run.json arm");
    return {
      id: reader.text(o, "id", "run.json arm"),
      label: reader.optionalText(o, "label", "run.json arm"),
      config: o.config,
    };
  });
  let git: Header["git"];
  if (raw.git !== undefined) {
    const o = reader.object(raw.git, "run.json git");
    git = {
      commit: reader.text(o, "commit", "run.json git"),
      dirty: o.dirty === true,
      changedPaths: reader.list(o, "changedPaths", "run.json git").map(String),
    };
  }
  return {
    runId: reader.text(raw, "runId", where),
    suite: reader.text(raw, "task", where),
    mode,
    replayFrom: raw.replayFrom === undefined ? [] : reader.list(raw, "replayFrom", where).map(String),
    capUsd: typeof raw.capUsd === "number" ? raw.capUsd : undefined,
    question: reader.optionalText(raw, "question", where),
    startedAt: reader.text(raw, "startedAt", where),
    endedAt: reader.optionalText(raw, "endedAt", where),
    dataset: raw.dataset === undefined ? undefined : reader.object(raw.dataset, "run.json dataset"),
    repetitions: reader.int(raw, "repetitions", where),
    arms,
    scenarios,
    bankReview:
      raw.bankReview === undefined ? undefined : reader.object(raw.bankReview, "run.json bankReview"),
    git,
  };
}

function runWarnings(header: Header): Warning[] {
  const warnings: Warning[] = [];
  const bank = header.bankReview;
  if (bank !== undefined && (bank.reviewedBy == null || bank.reviewedOn == null)) {
    warnings.push({
      code: "unsigned_bank",
      message:
        "The question bank has not been signed off, so results from this run are not evidence about the system.",
    });
  }
  if (header.git?.dirty === true) {
    warnings.push({
      code: "dirty_tree",
      message:
        "The working tree had uncommitted changes when this run was made, so its commit does not identify its code.",
      details: { changedPaths: header.git.changedPaths },
    });
  }
  return warnings;
}

async function importRun(
  request: ImportRequest,
  reader: Reader,
  files: SourceFiles,
  raw: Obj,
): Promise<AnyRecord[]> {
  const header = parseHeader(reader, raw);
  const location = resolve(request.location);
  const source = sourceRecord(request, location, header.runId, files);
  const sourceId = recordId(source);
  const base = { project: request.project, source: sourceId } as const;

  const covers = referenceAdapter.capabilities.scenarioDigestCovers;
  const run: RunRecord = {
    kind: "run",
    schemaVersion: SCHEMA_VERSIONS.run,
    project: request.project,
    suite: header.suite,
    key: { scheme: "native", runId: header.runId },
    ...(header.question === undefined ? {} : { question: header.question }),
    startedAt: known(header.startedAt),
    completion: known(header.endedAt === undefined ? "interrupted" : "completed"),
    configuration: known({
      mode: header.mode,
      repetitions: header.repetitions,
      ...(header.capUsd === undefined ? {} : { capUsd: header.capUsd }),
    }),
    arms: header.arms.map((arm) => ({
      armId: arm.id,
      ...(arm.label === undefined ? {} : { label: arm.label }),
      configuration:
        arm.config === undefined
          ? missing("the run header gives this arm no configuration")
          : known(arm.config as Json),
    })),
    sourceState:
      header.git === undefined
        ? {
            commit: missing("the run header has no git section"),
            dirty: missing("the run header has no git section"),
            changedPaths: missing("the run header has no git section"),
          }
        : {
            commit: known(header.git.commit),
            dirty: known(header.git.dirty),
            changedPaths: known(header.git.changedPaths),
          },
    dataset:
      header.dataset === undefined
        ? missing("the run header names no dataset")
        : known({ id: reader.text(header.dataset, "id", "run.json dataset") }),
    scenarioDigestCovers: covers.state === "known" ? known([...covers.value]) : covers,
    warnings: runWarnings(header),
    source: sourceId,
  };

  // Trials -> observations (and their output artifacts).
  const trials = await foldTrials(reader, files);
  const callsByTrial = await foldCalls(reader, files);
  const trialIds = new Set(trials.map((t) => t.id));
  for (const trialId of callsByTrial.keys()) {
    if (!trialIds.has(trialId))
      throw reader.fail(
        `calls.jsonl names trial ${JSON.stringify(trialId)}, which trials.jsonl never mentions`,
      );
  }
  const artifacts: ArtifactRecord[] = [];
  const observations = new Map<string, ObservationRecord>();
  const seenKeys = new Set<string>();
  const earlier = header.mode === "replay" ? await earlierObservations(request, header) : undefined;
  for (const trial of trials) {
    const naturalKey = `${trial.armId}\u0000${trial.scenarioId}\u0000${trial.repetition}`;
    if (seenKeys.has(naturalKey)) {
      throw reader.fail(
        `two trials share arm ${trial.armId}, scenario ${trial.scenarioId}, repetition ${trial.repetition}`,
      );
    }
    seenKeys.add(naturalKey);
    const outputPath = `outputs/${trial.armId}/${trial.scenarioId}.${trial.repetition}.txt`;
    const outputs: ObservationRecord["outputs"] = [];
    if (files.has(outputPath)) {
      const artifact = await referenceFile({
        project: request.project,
        scope: header.runId,
        name: outputPath.slice("outputs/".length),
        root: location,
        locator: outputPath,
        mediaType: "text/plain",
        source: sourceId,
      });
      artifacts.push(artifact);
      outputs.push({ role: "response", artifact: recordId(artifact) });
    }
    const digest = header.scenarios.get(trial.scenarioId);
    const outcome = OBSERVATION_OUTCOME[trial.state] ?? "interrupted";
    const calls = (callsByTrial.get(trial.id) ?? []).map((call, sequence) =>
      callRecord(reader, sequence, call),
    );
    // A replayed trial derives from the observation it took its result from; the replay run's header
    // says where the earlier runs were, and each trial is matched to theirs by its own key.
    let derivedFrom: RecordId<"observation"> | undefined;
    if (calls.some((c) => c.origin === "replay")) {
      derivedFrom = earlier?.get(naturalKey);
      if (derivedFrom === undefined) {
        throw reader.fail(
          `trial ${trial.armId} / ${trial.scenarioId} / ${trial.repetition} replays a saved result, but none of the runs named in replayFrom holds that trial`,
        );
      }
    }
    observations.set(trial.id, {
      kind: "observation",
      schemaVersion: SCHEMA_VERSIONS.observation,
      ...base,
      suite: header.suite,
      key: {
        scheme: "native",
        runId: header.runId,
        armId: trial.armId,
        scenarioId: trial.scenarioId,
        repetition: trial.repetition,
      },
      scenarioDigest:
        digest === undefined
          ? missing(`scenario ${trial.scenarioId} is not listed in the run header`)
          : known(digest as Digest),
      outcome,
      ...(outcome === "failed" ? { error: trial.error ?? "the trial failed and recorded no error" } : {}),
      calls,
      outputs,
      ...(derivedFrom === undefined ? {} : { derivedFrom }),
    });
  }

  const evaluationRecords = await importEvaluations(reader, files, header, base, observations, trials);
  return [source, run, ...artifacts, ...observations.values(), ...evaluationRecords];
}

/**
 * The observations of the runs a replay run names, by trial key (arm, scenario, repetition), the first
 * run that holds a trial winning. Reading them is how a replayed trial gets its `derivedFrom` link.
 */
async function earlierObservations(
  request: ImportRequest,
  header: Header,
): Promise<Map<string, RecordId<"observation">>> {
  const found = new Map<string, RecordId<"observation">>();
  for (const location of header.replayFrom) {
    const output = await importSource({ ...request, location });
    for (const record of output.records) {
      if (record.kind !== "observation" || record.key.scheme !== "native" || record.outcome !== "completed") {
        continue;
      }
      const key = `${record.key.armId}\u0000${record.key.scenarioId}\u0000${record.key.repetition}`;
      if (!found.has(key)) found.set(key, recordId(record));
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Evaluations and assessments
// ---------------------------------------------------------------------------------------------

function metricsOf(reader: Reader, line: Obj, where: string): Metric[] {
  const source = reader.object(line.metrics, `${where} metrics`);
  return METRIC_FIELDS.map((m) => {
    const value = source[m.field];
    return {
      name: m.name,
      unit: known(m.unit),
      direction: m.direction,
      aggregation: m.aggregation,
      value:
        typeof value === "number"
          ? { state: "computed" as const, value }
          : {
              state: "uncomputable" as const,
              reason: `the source reports no ${m.field} for this evaluation`,
            },
    };
  });
}

const CRITERION_STATES: Record<string, CriterionResult["state"]> = {
  pass: "passed",
  fail: "failed",
  not_evaluated: "not_evaluated",
  inapplicable: "inapplicable",
  error: "error",
};

interface Judged {
  readonly line: Obj;
  readonly trialId: string;
  readonly evaluatorId: string;
  readonly revision: string;
  record: EvaluationRecord;
}

async function importEvaluations(
  reader: Reader,
  files: SourceFiles,
  header: Header,
  base: { readonly project: string; readonly source: RecordId<"source"> },
  observations: ReadonlyMap<string, ObservationRecord>,
  trials: readonly TrialState[],
): Promise<AnyRecord[]> {
  const commit =
    header.git === undefined
      ? missing<string>("the run header has no git section")
      : known(header.git.commit);
  const build = (
    line: Obj,
    where: string,
    amended: boolean,
    supersedes: RecordId<"evaluation"> | undefined,
  ): Judged => {
    const trialId = reader.text(line, "trialId", where);
    const observation = observations.get(trialId);
    if (observation === undefined)
      throw reader.fail(`${where}: no trial ${JSON.stringify(trialId)} in trials.jsonl`);
    const evaluator = reader.object(line.evaluator, `${where} evaluator`);
    const evaluatorId = reader.text(evaluator, "id", `${where} evaluator`);
    const revision = String(reader.int(evaluator, "revision", `${where} evaluator`));
    const hash = reader.optionalText(line, "expectationHash", where);
    const recorded: Evaluator = amended
      ? {
          id: evaluatorId,
          revision,
          kind: "human",
          scorerCommit: missing("a human review amendment has no scorer"),
        }
      : { id: evaluatorId, revision, kind: "deterministic", scorerCommit: commit };
    const record: EvaluationRecord = {
      kind: "evaluation",
      schemaVersion: SCHEMA_VERSIONS.evaluation,
      ...base,
      suite: header.suite,
      trial: identityKey(observation),
      observation: recordId(observation),
      sourceEvaluationId: reader.text(line, "id", where),
      evaluator: recorded,
      expectations:
        hash === undefined ? missing("the source records no expectation hash") : known(hash as Digest),
      results: reader.list(line, "criteria", where).map((entry) => {
        const o = reader.object(entry, `${where} criterion`);
        const state = CRITERION_STATES[reader.text(o, "state", `${where} criterion`)];
        if (state === undefined) throw reader.fail(`${where}: unknown criterion state`);
        return { criterion: reader.text(o, "id", `${where} criterion`), state };
      }),
      metrics: metricsOf(reader, line, where),
      ...(supersedes === undefined ? {} : { supersedes }),
    };
    return { line, trialId, evaluatorId, revision, record };
  };

  const originals = new Map<string, Judged>();
  if (files.has("evaluations.jsonl")) {
    for (const [index, line] of (await reader.lines(files, "evaluations.jsonl")).entries()) {
      const judged = build(line, `evaluations.jsonl line ${index + 1}`, false, undefined);
      if (originals.has(judged.trialId)) {
        throw reader.fail(`evaluations.jsonl evaluates trial ${JSON.stringify(judged.trialId)} twice`);
      }
      originals.set(judged.trialId, judged);
    }
  }

  // Review rounds, in numeric order. Each amendment supersedes the trial's latest earlier evaluation.
  const rounds = files.paths
    .map((path) => ({ path, match: /^evaluations\.reviewed-(\d+)\.jsonl$/.exec(path) }))
    .filter((entry): entry is { path: string; match: RegExpExecArray } => entry.match !== null)
    .map(({ path, match }) => ({ path, round: Number(match[1]) }))
    .sort((a, b) => a.round - b.round);
  const latest = new Map<string, Judged>(originals);
  const amendments: { round: number; judged: Judged }[] = [];
  for (const { path, round } of rounds) {
    const seen = new Set<string>();
    for (const [index, line] of (await reader.lines(files, path)).entries()) {
      const where = `${path} line ${index + 1}`;
      const trialId = reader.text(line, "trialId", where);
      const previous = latest.get(trialId);
      if (previous === undefined)
        throw reader.fail(
          `${where}: amends trial ${JSON.stringify(trialId)}, which has no original evaluation`,
        );
      if (seen.has(trialId))
        throw reader.fail(`${where}: trial ${JSON.stringify(trialId)} is amended twice in one round`);
      seen.add(trialId);
      const judged = build(line, where, true, recordId(previous.record));
      if (judged.evaluatorId !== previous.evaluatorId || judged.revision !== previous.revision) {
        throw reader.fail(
          `${where}: the amendment names a different evaluator than the evaluation it amends`,
        );
      }
      amendments.push({ round, judged });
      latest.set(trialId, judged);
    }
  }

  // Populations: per arm and evaluator, the original population and one population per review round
  // that amended anything in that group.
  const armOf = new Map(trials.map((t) => [t.id, t.armId]));
  const groups = new Map<string, Judged[]>();
  const groupOfTrial = new Map<string, string>();
  for (const judged of originals.values()) {
    const key = JSON.stringify([armOf.get(judged.trialId), judged.evaluatorId, judged.revision]);
    groups.set(key, [...(groups.get(key) ?? []), judged]);
    groupOfTrial.set(judged.trialId, key);
  }
  const expectedTrials = header.scenarios.size * header.repetitions;
  const expectationVersion =
    typeof header.dataset?.expectationVersion === "string"
      ? known(header.dataset.expectationVersion)
      : missing<string>("the run header states no expectation version");

  const assessments: AssessmentRecord[] = [];
  for (const [groupKey, members] of groups) {
    const first = members[0];
    if (first === undefined) continue;
    const armId = armOf.get(first.trialId);
    const trialOf = (j: Judged): string => j.record.trial;
    const sorted = [...members].sort((a, b) => (trialOf(a) < trialOf(b) ? -1 : 1));
    const population = (
      label: string,
      chosen: { judged: Judged; basis: AssessmentRecord["members"][number]["basis"] }[],
      supersedes?: RecordId<"assessment">,
    ): AssessmentRecord => ({
      kind: "assessment",
      schemaVersion: SCHEMA_VERSIONS.assessment,
      ...base,
      suite: header.suite,
      run: { scheme: "native", runId: header.runId },
      ...(armId === undefined ? {} : { armId }),
      label,
      evaluator: first.record.evaluator,
      expectationVersion,
      settings: {},
      expectedTrials: known(expectedTrials),
      members: chosen.map(({ judged, basis }) => ({
        trial: trialOf(judged),
        evaluation: recordId(judged.record),
        basis,
      })),
      metrics: populationMetrics(chosen.map((c) => c.judged.record)),
      ...(supersedes === undefined ? {} : { supersedes }),
    });

    let previous = population(
      "original",
      sorted.map((judged) => ({ judged, basis: "original" as const })),
    );
    assessments.push(previous);
    const roundsHere = [
      ...new Set(
        amendments.filter((a) => groupOfTrial.get(a.judged.trialId) === groupKey).map((a) => a.round),
      ),
    ].sort((a, b) => a - b);
    for (const round of roundsHere) {
      const chosen = sorted.map((original) => {
        const amended = amendments
          .filter((a) => a.round <= round && a.judged.trialId === original.trialId)
          .at(-1);
        return amended === undefined
          ? { judged: original, basis: "carried_forward" as const }
          : { judged: amended.judged, basis: "amended" as const };
      });
      previous = population(`reviewed-${round}`, chosen, recordId(previous));
      assessments.push(previous);
    }
  }

  return [
    ...[...originals.values()].map((j) => j.record),
    ...amendments.map((a) => a.judged.record),
    ...assessments,
  ];
}

// ---------------------------------------------------------------------------------------------
// Legacy shape
// ---------------------------------------------------------------------------------------------

async function importLegacy(
  request: ImportRequest,
  reader: Reader,
  files: SourceFiles,
): Promise<AnyRecord[]> {
  const location = resolve(request.location);
  const runId = basename(location);
  const results = reader.object(await reader.json(files, "results.json"), "results.json");
  const why = "legacy run: this source has no run header";
  const source = sourceRecord(request, location, `legacy:${runId}`, files);
  const sourceId = recordId(source);
  const run: RunRecord = {
    kind: "run",
    schemaVersion: SCHEMA_VERSIONS.run,
    project: request.project,
    suite: "legacy",
    key: { scheme: "legacy", runId },
    startedAt: missing(why),
    completion: missing(why),
    configuration: missing(why),
    arms: [],
    sourceState: { commit: missing(why), dirty: missing(why), changedPaths: missing(why) },
    dataset: missing(why),
    scenarioDigestCovers: missing(why),
    warnings: [],
    source: sourceId,
  };
  const seen = new Set<string>();
  const observations = reader
    .list(results, "cases", "results.json")
    .map((entry, index): ObservationRecord => {
      const where = `results.json case ${index + 1}`;
      const o = reader.object(entry, where);
      const caseKey = reader.text(o, "name", where);
      if (seen.has(caseKey)) throw reader.fail(`${where}: case ${JSON.stringify(caseKey)} appears twice`);
      seen.add(caseKey);
      const error = reader.optionalText(o, "error", where);
      return {
        kind: "observation",
        schemaVersion: SCHEMA_VERSIONS.observation,
        project: request.project,
        suite: "legacy",
        key: { scheme: "legacy", runId, caseKey },
        scenarioDigest: missing(why),
        outcome: error === undefined ? "completed" : "failed",
        ...(error === undefined ? {} : { error }),
        calls: [],
        outputs: [],
        source: sourceId,
      };
    });
  return [source, run, ...observations];
}
