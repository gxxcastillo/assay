import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ObservationKey } from "@assay/records";
import { FORMAT_VERSION } from "../reference/format";
import type {
  ArmSummary,
  CallIntentLine,
  CallOutcomeLine,
  EvaluationLine,
  LegacyResults,
  RunHeader,
  SummaryFile,
  TrialLine,
} from "../reference/format";

// Builders for synthetic evaluation sources in the reference format. Everything is invented and
// deterministic: the same options always write the same bytes. Ids that look random in a real source
// (trial, call, and evaluation ids) are derived from `idSeed`, so two builds with different seeds
// differ only in those ids.

export interface TrialKey {
  readonly armId: string;
  readonly scenarioId: string;
  readonly repetition: number;
}

export type TrialState = "completed" | "failed" | "skipped" | "interrupted";

export interface CallPlan {
  /** `no_outcome`: the call was dispatched and its outcome never recorded. */
  readonly status: "succeeded" | "failed" | "no_outcome";
  /** What the outcome reports in USD; `null` for an outcome that reports no cost. Ignored for mock runs. */
  readonly usd?: number | null;
}

export interface TrialPlan {
  /** `interrupted`: the lifecycle log stops at "running". */
  readonly state: TrialState;
  readonly error?: string;
  readonly calls: readonly CallPlan[];
  /** Gate results of the original evaluation; absent when the trial was not evaluated. */
  readonly evaluation?:
    { readonly passed: number; readonly total: number; readonly pendingReview: boolean } | undefined;
  /** Whether an output file is written. */
  readonly output: boolean;
}

export interface FrameworkRunOptions {
  readonly runId: string;
  readonly suite?: string;
  readonly mode?: "live" | "mock" | "replay";
  /** A replay run's header names where the runs it replays were. */
  readonly replayFrom?: readonly string[];
  /** Spend cap written to the header of a live run. Default 2. Mock and replay runs never have one. */
  readonly capUsd?: number;
  readonly arms?: readonly string[];
  /** How many scenarios (sc-01, sc-02, ...). Default 4. */
  readonly scenarios?: number;
  readonly repetitions?: number;
  readonly bank?: "signed" | "unsigned";
  readonly git?: {
    readonly commit?: string;
    readonly dirty?: boolean;
    readonly changedPaths?: readonly string[];
  };
  /** Seeds the generated trial, call, and evaluation ids. Default: the run id. */
  readonly idSeed?: string;
  /**
   * Scenarios whose digest differs from the default, as a later edit of the scenario would. A digest
   * that covers input and expectation changes with either, so the expectation hash of their evaluations
   * differs too.
   */
  readonly changedScenarios?: readonly string[];
  /** The run never finished: `endedAt` is null. */
  readonly unfinished?: boolean;
  /** Adjusts the default plan of individual trials. `index` counts trials in arm, scenario, repetition order. */
  readonly plan?: (key: TrialKey, index: number, base: TrialPlan) => Partial<TrialPlan>;
  /**
   * Review rounds. Round n writes `evaluations.reviewed-n.jsonl` with one amendment for each
   * evaluated, pending trial the predicate selects.
   */
  readonly reviews?: readonly ((key: TrialKey, index: number) => boolean)[];
}

export interface BuiltTrial {
  readonly key: TrialKey;
  readonly observation: ObservationKey;
  /** The source's own (random-looking) trial id. */
  readonly trialId: string;
  readonly state: TrialState;
  readonly calls: number;
  readonly evaluated: boolean;
  /** Review rounds (1-based) that amended this trial. */
  readonly amendedIn: readonly number[];
}

export interface BuiltRun {
  /** The run directory. */
  readonly location: string;
  readonly runId: string;
  readonly mode: "live" | "mock" | "replay";
  readonly arms: readonly string[];
  readonly trials: readonly BuiltTrial[];
  /** The source's own totals, exactly as written to `summary.json`. */
  readonly summary: SummaryFile;
  readonly reviewRounds: number;
}

export interface BuiltLegacyRun {
  readonly location: string;
  readonly runId: string;
  readonly observations: readonly ObservationKey[];
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const digestOf = (text: string): string => `sha256:${sha(text)}`;
const idOf = (prefix: string, ...parts: (string | number)[]): string =>
  `${prefix}-${sha(parts.join("|")).slice(0, 12)}`;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

const jsonl = (lines: readonly unknown[]): string => lines.map((l) => `${JSON.stringify(l)}\n`).join("");
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const START = Date.parse("2030-03-01T09:00:00Z");
const stamp = (seconds: number): string => new Date(START + seconds * 1000).toISOString();

const LIVE_CALL_USD = 0.0125;
/** The cost a call's outcome reports: the planned figure, the default when none is planned, or null for no cost. */
const reportedUsd = (call: CallPlan): number | null => (call.usd === undefined ? LIVE_CALL_USD : call.usd);

function defaultPlan(mode: "live" | "mock" | "replay", index: number): TrialPlan {
  return {
    state: "completed",
    calls: [{ status: "succeeded", ...(mode === "live" ? { usd: LIVE_CALL_USD } : {}) }],
    evaluation: { passed: 3 + (index % 2), total: 4, pendingReview: true },
    output: true,
  };
}

/** Writes a run directory in the reference format under `root` (named by the run id) and describes it. */
export function writeFrameworkRun(root: string, options: FrameworkRunOptions): BuiltRun {
  const {
    runId,
    suite = "answers",
    mode = "live",
    arms = ["A0-base", "A1-terse"],
    repetitions = 2,
    idSeed = runId,
  } = options;
  const scenarioIds = Array.from(
    { length: options.scenarios ?? 4 },
    (_, i) => `sc-${String(i + 1).padStart(2, "0")}`,
  );
  const location = join(root, runId);
  mkdirSync(join(location, "outputs"), { recursive: true });

  const git = {
    commit: options.git?.commit ?? "c0ffee1",
    dirty: options.git?.dirty ?? false,
    changedPaths: [...(options.git?.changedPaths ?? [])],
  };
  const signed = (options.bank ?? "signed") === "signed";
  const header: RunHeader = {
    formatVersion: FORMAT_VERSION,
    runId,
    task: suite,
    mode,
    ...(mode === "live" ? { capUsd: options.capUsd ?? 2 } : {}),
    ...(mode === "replay" ? { replayFrom: [...(options.replayFrom ?? [])] } : {}),
    question: `Synthetic question for ${runId}`,
    startedAt: stamp(0),
    endedAt: options.unfinished === true ? null : stamp(3600),
    dataset: { id: "synthetic-set-v1", expectationVersion: "expectations-v1" },
    repetitions,
    arms: arms.map((id) => ({ id, label: `Arm ${id}`, config: { variant: id, temperature: 0 } })),
    scenarios: scenarioIds.map((id) => ({
      id,
      digest: digestOf(`scenario:${id}${options.changedScenarios?.includes(id) === true ? ":changed" : ""}`),
    })),
    bankReview: signed
      ? { reviewedBy: "reviewer-1", reviewedOn: "2030-02-20" }
      : { reviewedBy: null, reviewedOn: null },
    git,
  };

  // Plan every trial.
  interface Planned {
    key: TrialKey;
    index: number;
    id: string;
    plan: TrialPlan;
  }
  const planned: Planned[] = [];
  for (const armId of arms) {
    for (const scenarioId of scenarioIds) {
      for (let repetition = 0; repetition < repetitions; repetition++) {
        const key = { armId, scenarioId, repetition };
        const index = planned.length;
        const base = defaultPlan(mode, index);
        const adjusted = { ...base, ...options.plan?.(key, index, base) };
        planned.push({
          key,
          index,
          id: idOf("trial", idSeed, armId, scenarioId, repetition),
          plan: adjusted,
        });
      }
    }
  }

  // Trial lifecycle log: every trial is queued first, then each runs, then each ends, so the log
  // interleaves trials and a reader must fold by id.
  let tick = 1;
  const lifecycle = (p: Planned, state: TrialLine["state"], error?: string): TrialLine => ({
    id: p.id,
    armId: p.key.armId,
    scenarioId: p.key.scenarioId,
    repetition: p.key.repetition,
    state,
    ...(error === undefined ? {} : { error }),
    at: stamp(tick++),
  });
  const trialLines: TrialLine[] = [];
  for (const p of planned) trialLines.push(lifecycle(p, "queued"));
  for (const p of planned) if (p.plan.state !== "skipped") trialLines.push(lifecycle(p, "running"));
  for (const p of planned) {
    if (p.plan.state === "interrupted") continue;
    const error = p.plan.state === "failed" ? (p.plan.error ?? "synthetic failure") : undefined;
    trialLines.push(lifecycle(p, p.plan.state, error));
  }

  // Calls: an intent for each call and, unless the outcome was lost, an outcome patch.
  const callLines: (CallIntentLine | CallOutcomeLine)[] = [];
  const summaries: Record<string, ArmSummary> = {};
  for (const armId of arms) {
    const own = planned.filter((p) => p.key.armId === armId);
    const calls = own.flatMap((p) => p.plan.calls);
    const live = mode === "live";
    summaries[armId] = {
      trials: own.length,
      completed: own.filter((p) => p.plan.state === "completed").length,
      failed: own.filter((p) => p.plan.state === "failed").length,
      skipped: own.filter((p) => p.plan.state === "skipped").length,
      interrupted: own.filter((p) => p.plan.state === "interrupted").length,
      calls: {
        total: calls.length,
        live: live ? calls.length : 0,
        mock: mode === "mock" ? calls.length : 0,
        ...(mode === "replay" ? { replay: calls.length } : {}),
      },
      unknownOutcomeCalls: calls.filter((c) => c.status === "no_outcome").length,
      unknownCostCalls: live
        ? calls.filter((c) => c.status === "no_outcome" || reportedUsd(c) === null).length
        : 0,
      costUsd: live
        ? round4(calls.reduce((sum, c) => sum + (c.status === "no_outcome" ? 0 : (reportedUsd(c) ?? 0)), 0))
        : 0,
    };
  }
  for (const p of planned) {
    p.plan.calls.forEach((call, k) => {
      const id = idOf("call", idSeed, p.id, k);
      callLines.push({
        type: "intent",
        id,
        trialId: p.id,
        origin: mode,
        requestHash: digestOf(`request:${p.key.armId}:${p.key.scenarioId}:${p.key.repetition}:${k}`),
        status: "dispatching",
        at: stamp(tick++),
      });
      if (call.status === "no_outcome") return;
      callLines.push({
        type: "outcome",
        id,
        status: call.status,
        ...(mode === "live" ? { usd: reportedUsd(call) } : {}),
        inputTokens: 120,
        outputTokens: 40,
        ...(call.status === "failed" ? { error: "synthetic provider error" } : {}),
      });
    });
  }

  // Evaluations, original and reviewed.
  const evaluationLine = (
    p: Planned,
    id: string,
    createdAt: string,
    evaluation: NonNullable<TrialPlan["evaluation"]>,
    review?: { reviewer: string; verdict: "pass" | "fail" },
  ): EvaluationLine => {
    const pending = review === undefined && evaluation.pendingReview;
    const gates = Array.from({ length: evaluation.total }, (_, i) => ({
      id: `gate-${i + 1}`,
      state: i < evaluation.passed ? ("pass" as const) : ("fail" as const),
    }));
    const rubric =
      evaluation.pendingReview || review !== undefined
        ? [{ id: "rubric", state: review === undefined ? ("not_evaluated" as const) : review.verdict }]
        : [];
    return {
      id,
      trialId: p.id,
      evaluator: { id: "gates", revision: 3 },
      expectationHash: digestOf(
        `expectations:v1${options.changedScenarios?.includes(p.key.scenarioId) === true ? ":changed" : ""}`,
      ),
      createdAt,
      criteria: [...gates, ...rubric],
      metrics: {
        gatesPassed: evaluation.passed,
        gatesTotal: evaluation.total,
        pendingReview: pending ? 1 : 0,
        passRate: evaluation.total > 0 ? evaluation.passed / evaluation.total : null,
      },
      ...(review === undefined ? {} : { reviewer: review.reviewer }),
    };
  };
  const evaluated = planned.filter((p) => p.plan.evaluation !== undefined);
  const evaluations = evaluated.map((p) =>
    evaluationLine(
      p,
      idOf("eval", idSeed, p.id),
      stamp(tick++),
      p.plan.evaluation as NonNullable<TrialPlan["evaluation"]>,
    ),
  );
  const reviews = options.reviews ?? [];
  const amendedIn = new Map<string, number[]>();
  const reviewFiles = reviews.map((selects, round) =>
    evaluated
      .filter((p) => p.plan.evaluation?.pendingReview === true && selects(p.key, p.index))
      .map((p) => {
        amendedIn.set(p.id, [...(amendedIn.get(p.id) ?? []), round + 1]);
        return evaluationLine(
          p,
          idOf("review", idSeed, round + 1, p.id),
          stamp(tick++),
          p.plan.evaluation as NonNullable<TrialPlan["evaluation"]>,
          { reviewer: "reviewer-1", verdict: p.index % 2 === 0 ? "pass" : "fail" },
        );
      }),
  );

  // Outputs.
  for (const p of planned) {
    if (!p.plan.output || p.plan.state !== "completed") continue;
    const file = join(location, outputPath(p.key));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `synthetic output for ${p.key.armId} on ${p.key.scenarioId} (repetition ${p.key.repetition})\n`,
    );
  }

  const summary: SummaryFile = { arms: summaries };
  writeFileSync(join(location, "run.json"), json(header));
  writeFileSync(join(location, "trials.jsonl"), jsonl(trialLines));
  writeFileSync(join(location, "calls.jsonl"), jsonl(callLines));
  writeFileSync(join(location, "evaluations.jsonl"), jsonl(evaluations));
  reviewFiles.forEach((lines, round) => {
    writeFileSync(join(location, `evaluations.reviewed-${round + 1}.jsonl`), jsonl(lines));
  });
  writeFileSync(join(location, "summary.json"), json(summary));

  return {
    location,
    runId,
    mode,
    arms,
    reviewRounds: reviews.length,
    summary,
    trials: planned.map((p) => ({
      key: p.key,
      observation: { scheme: "native", runId, ...p.key },
      trialId: p.id,
      state: p.plan.state,
      calls: p.plan.calls.length,
      evaluated: p.plan.evaluation !== undefined,
      amendedIn: amendedIn.get(p.id) ?? [],
    })),
  };
}

function outputPath(key: TrialKey): string {
  return `outputs/${key.armId}/${key.scenarioId}.${key.repetition}.txt`;
}

/** Writes a legacy run (`results.json` only, no header) under `root`, in a directory named by the run id. */
export function writeLegacyRun(
  root: string,
  options: { readonly runId: string; readonly cases?: readonly { name: string; error?: string }[] },
): BuiltLegacyRun {
  const cases = options.cases ?? [
    { name: "label with spaces 1" },
    { name: "label with spaces 2", error: "synthetic parse failure" },
    { name: "Odd Label (3)" },
  ];
  const location = join(root, options.runId);
  mkdirSync(location, { recursive: true });
  const results: LegacyResults = { title: "synthetic legacy run", cases };
  writeFileSync(join(location, "results.json"), json(results));
  return {
    location,
    runId: options.runId,
    observations: cases.map((c) => ({ scheme: "legacy", runId: options.runId, caseKey: c.name })),
  };
}

/** Writes a small run whose header states a format version the reference adapter does not read. */
export function writeUnsupportedVersionRun(root: string, runId = "future-2030-04-01"): string {
  const built = writeFrameworkRun(root, { runId, scenarios: 1, repetitions: 1, arms: ["A0-base"] });
  const header = JSON.parse(readFileSync(join(built.location, "run.json"), "utf8")) as RunHeader;
  writeFileSync(join(built.location, "run.json"), json({ ...header, formatVersion: FORMAT_VERSION + 1 }));
  return built.location;
}

/**
 * Copies a source directory into `intoDirectory`, keeping its name, and returns the copy's location:
 * the same source at a second physical location.
 */
export function copySource(location: string, intoDirectory: string): string {
  mkdirSync(intoDirectory, { recursive: true });
  const target = join(intoDirectory, basename(location));
  cpSync(location, target, { recursive: true });
  return target;
}

/**
 * Changes a source in place so that its content differs while its identities do not: the first
 * completed trial of a run is logged as failed after the fact (a legacy run's first case gets an
 * error). This is how a deliberately altered copy is made.
 */
export function alterSource(location: string): void {
  if (existsSync(join(location, "run.json"))) {
    const path = join(location, "trials.jsonl");
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const target = lines
      .map((line) => JSON.parse(line) as TrialLine)
      .find((line) => line.state === "completed");
    if (target === undefined) throw new Error(`${location} has no completed trial to alter`);
    const altered: TrialLine = {
      ...target,
      state: "failed",
      error: "altered after the fact",
      at: stamp(99_999),
    };
    writeFileSync(path, `${lines.join("\n")}\n${JSON.stringify(altered)}\n`);
    return;
  }
  const path = join(location, "results.json");
  const results = JSON.parse(readFileSync(path, "utf8")) as LegacyResults;
  const [first, ...rest] = results.cases;
  if (first === undefined) throw new Error(`${location} has no case to alter`);
  writeFileSync(path, json({ ...results, cases: [{ ...first, error: "altered after the fact" }, ...rest] }));
}
