import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RunRefusedError } from "@assay/adapter-contract";
import type { RunOutput, RunRequest } from "@assay/adapter-contract";
import type { Json, OperationUsage } from "@assay/records";
import { writeFrameworkRun } from "../fixtures/build";
import type { BuiltRun, TrialKey, TrialPlan } from "../fixtures/build";
import type { RunHeader } from "./format";

// The reference adapter's `run`: a synthetic runner. It writes an invented run in the reference format
// under the directory it is given, the way a project's runner writes its own files, and reports where
// they are and how the run ended. It makes no call to any model or network and spends nothing, but it
// behaves like a runner that could: a live request needs a cap and the runner honors it (it stops
// when the next call would not fit), usage is reported, a mock request never produces a live call, a
// replay takes its results from earlier runs and never calls anything, and it can stop part-way (an
// interruption or a crash) with a paid call still in flight, so what Assay does with unfinished runs
// and unknown outcomes can be shown on invented data.
//
// The request's `options` (plain JSON) shape the invented run:
//   arms (list of ids), scenarios (count), repetitions (count)
//   stopAfter (the run stops after this many trials)
//   stopAs ("interrupted", the default, or "failed")
//   paidCallInFlight (live only: the trial after the last one done dispatched a call whose outcome was never recorded)

/** What one invented live call costs, as the synthetic fixtures write it. */
const CALL_USD = 0.0125;

const isObject = (value: Json): value is Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface Shape {
  readonly arms: readonly string[] | undefined;
  readonly scenarios: number | undefined;
  readonly repetitions: number | undefined;
  readonly stopAfter: number | undefined;
  readonly stopAs: "interrupted" | "failed";
  readonly paidCallInFlight: boolean;
}

function shapeOf(options: Json): Shape {
  const o = isObject(options) ? options : {};
  const count = (key: string): number | undefined => {
    const value = o[key];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new RunRefusedError(`option ${key} must be a non-negative whole number`);
    }
    return value;
  };
  const arms = o.arms;
  if (arms !== undefined && !(Array.isArray(arms) && arms.every((a) => typeof a === "string" && a !== ""))) {
    throw new RunRefusedError("option arms must be a list of arm ids");
  }
  const stopAs = o.stopAs ?? "interrupted";
  if (stopAs !== "interrupted" && stopAs !== "failed") {
    throw new RunRefusedError('option stopAs must be "interrupted" or "failed"');
  }
  return {
    arms: arms as string[] | undefined,
    scenarios: count("scenarios"),
    repetitions: count("repetitions"),
    stopAfter: count("stopAfter"),
    stopAs,
    paidCallInFlight: o.paidCallInFlight === true,
  };
}

/** The earlier run a replay reproduces: its arms, how many scenarios and repetitions, and the trials it holds. */
function replayedShape(location: string): { arms: string[]; scenarios: number; repetitions: number } {
  const path = join(resolve(location), "run.json");
  if (!existsSync(path))
    throw new RunRefusedError(`replayFrom ${location} is not a run directory (no run.json)`);
  const header = JSON.parse(readFileSync(path, "utf8")) as RunHeader;
  return {
    arms: header.arms.map((a) => a.id),
    scenarios: header.scenarios.length,
    repetitions: header.repetitions,
  };
}

const keyOf = (key: TrialKey): string => `${key.armId}\u0000${key.scenarioId}\u0000${key.repetition}`;

/** Which trials of the earlier runs completed, so a replay can tell a hit from a miss. */
function savedTrials(locations: readonly string[]): Set<string> {
  const saved = new Set<string>();
  for (const location of locations) {
    const lines = readFileSync(join(resolve(location), "trials.jsonl"), "utf8")
      .trim()
      .split("\n");
    const state = new Map<string, { armId: string; scenarioId: string; repetition: number; state: string }>();
    for (const line of lines) {
      const trial = JSON.parse(line) as {
        id: string;
        armId: string;
        scenarioId: string;
        repetition: number;
        state: string;
      };
      state.set(trial.id, trial);
    }
    for (const trial of state.values()) {
      if (trial.state === "completed") saved.add(keyOf(trial));
    }
  }
  return saved;
}

function nextRunId(output: string, suite: string, mode: string): string {
  for (let n = 1; ; n++) {
    const candidate = `${suite}-${mode}-${n}`;
    if (!existsSync(join(output, candidate))) return candidate;
  }
}

/** The usage of what the invented run did: its calls, and its cost where the run could have billed. */
function usageOf(built: BuiltRun, mode: RunRequest["mode"]): OperationUsage {
  const arms = Object.values(built.summary.arms);
  const calls = arms.reduce((sum, a) => sum + a.calls.total, 0);
  if (mode !== "live") return { calls, cost: { basis: "not_billed" } };
  const unknown = arms.reduce((sum, a) => sum + a.unknownCostCalls, 0);
  const known = Math.round(arms.reduce((sum, a) => sum + a.costUsd, 0) * 10_000) / 10_000;
  if (unknown > 0) {
    return {
      calls,
      cost: {
        basis: "unknown",
        reason: `${unknown} call${unknown === 1 ? "" : "s"} dispatched with no recorded cost; at least $${known} is billed`,
      },
    };
  }
  return { calls, cost: { basis: "billed", usd: known } };
}

export async function runSource(request: RunRequest): Promise<RunOutput> {
  const { mode } = request;
  if (request.output === undefined || request.output.trim() === "") {
    throw new RunRefusedError("the reference runner has no default runs directory: name one with output");
  }
  if (mode === "live" && !(typeof request.capUsd === "number" && request.capUsd > 0)) {
    throw new RunRefusedError(
      "a live run needs a positive spend cap; the reference runner never runs uncapped",
    );
  }
  if (mode === "replay" && (request.replayFrom === undefined || request.replayFrom.length === 0)) {
    throw new RunRefusedError("a replay needs the earlier runs to replay from (replayFrom)");
  }
  const shape = shapeOf(request.options);
  const output = resolve(request.output);
  const runId = request.runId ?? nextRunId(output, request.suite, mode);
  if (existsSync(join(output, runId))) {
    throw new RunRefusedError(`${runId} already exists under ${output}; the runner does not overwrite a run`);
  }

  let arms = shape.arms;
  let scenarios = shape.scenarios;
  let repetitions = shape.repetitions;
  let saved: Set<string> | undefined;
  if (mode === "replay") {
    const first = replayedShape((request.replayFrom as readonly string[])[0] as string);
    arms = first.arms;
    scenarios = first.scenarios;
    repetitions = first.repetitions;
    saved = savedTrials(request.replayFrom as readonly string[]);
  }
  const trials = (arms?.length ?? 2) * (scenarios ?? 4) * (repetitions ?? 2);

  // Where the run stops, if it does: the caller asked for it, the caller interrupted it, or the cap
  // would be exceeded by the next call.
  let stopAfter = shape.stopAfter;
  let reason: string | undefined;
  let stopAs = shape.stopAs;
  if (request.signal?.aborted === true) {
    stopAfter = 0;
    stopAs = "interrupted";
    reason = "interrupted by the caller before the first trial";
  }
  if (mode === "live" && request.capUsd !== undefined) {
    const affordable = Math.floor(request.capUsd / CALL_USD + 1e-9);
    if (affordable < trials && (stopAfter === undefined || affordable < stopAfter)) {
      stopAfter = affordable;
      stopAs = "interrupted";
      reason = `the cap of $${request.capUsd} was reached after ${affordable} trial${affordable === 1 ? "" : "s"}`;
    }
  }
  if (stopAfter !== undefined && stopAfter < trials && reason === undefined) {
    reason = `${stopAs === "failed" ? "the runner crashed" : "the run was interrupted"} after ${stopAfter} of ${trials} trials`;
  }

  const built = writeFrameworkRun(output, {
    runId,
    suite: request.suite,
    mode,
    ...(mode === "live" && request.capUsd !== undefined ? { capUsd: request.capUsd } : {}),
    ...(mode === "replay" ? { replayFrom: request.replayFrom as readonly string[] } : {}),
    ...(arms === undefined ? {} : { arms }),
    ...(scenarios === undefined ? {} : { scenarios }),
    ...(repetitions === undefined ? {} : { repetitions }),
    unfinished: stopAfter !== undefined && stopAfter < trials,
    plan: (key, index): Partial<TrialPlan> => {
      const stopped = stopAfter !== undefined && index >= stopAfter;
      if (stopped) {
        const inFlight = mode === "live" && shape.paidCallInFlight && index === stopAfter;
        return {
          state: "interrupted",
          calls: inFlight ? [{ status: "no_outcome" }] : [],
          evaluation: undefined,
          output: false,
        };
      }
      if (mode === "replay") {
        return saved?.has(keyOf(key)) === true
          ? { calls: [{ status: "succeeded" }], evaluation: undefined }
          : {
              state: "failed",
              error: "replay miss: no saved result for this trial in the runs named",
              calls: [],
              evaluation: undefined,
              output: false,
            };
      }
      return {};
    },
  });

  const unfinished = stopAfter !== undefined && stopAfter < trials;
  const outcome = !unfinished ? "completed" : stopAs;
  const summary: Json = {
    runId,
    suite: request.suite,
    mode,
    trials: built.trials.length,
    completed: built.trials.filter((t) => t.state === "completed").length,
    failed: built.trials.filter((t) => t.state === "failed").length,
    interrupted: built.trials.filter((t) => t.state === "interrupted").length,
  };
  return {
    outcome,
    locations: [built.location],
    summary,
    warnings: [],
    ...(reason === undefined ? {} : { reason }),
    usage: usageOf(built, mode),
  };
}
