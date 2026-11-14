import { operationUsageProblems } from "@assay/records";
import type { Json, OperationUsage } from "@assay/records";
import type { Adapter, RunDeclaration } from "./adapter";
import { evaluateDispatch } from "./gate";
import type { Destination, DispatchDecision, Permission } from "./gate";

// The `run` operation: Assay delegates to the project's own runner through the adapter. The runner
// writes its native files exactly as it does when it is used directly, and `run` says where they are
// and how the run ended. Assay then reads those files back through the adapter's own `import`, so a
// delegated run and a direct import of the same files are one piece of evidence and the second is a
// no-op. The adapter never touches the store and returns no records.

/** How the run executes. Only `live` can spend; `mock` and `replay` never bill. */
export type RunMode = "mock" | "replay" | "live";
export const RUN_MODES: readonly RunMode[] = ["mock", "replay", "live"];

export const isRunMode = (value: unknown): value is RunMode =>
  typeof value === "string" && (RUN_MODES as readonly string[]).includes(value);

/** How the runner ended, as it reports it. */
export type RunOutcome = "completed" | "interrupted" | "failed";
export const RUN_OUTCOMES: readonly RunOutcome[] = ["completed", "interrupted", "failed"];

/**
 * Everything a `run` call may know. Assay checks the request before it asks the adapter anything and
 * has already passed the dispatch gate, so a live request only reaches the adapter authorized, with a
 * positive cap, and for an adapter that declares it supports the project's spend control.
 */
export interface RunRequest {
  readonly project: string;
  /** The suite or task to run, by the name the project's runner knows it by. */
  readonly suite: string;
  readonly mode: RunMode;
  /**
   * The project's spend cap in USD: present if and only if `mode` is `live`, a finite number above
   * zero, supplied by the person who authorized the spend. The runner must honor it or throw a
   * `RunRefusedError` before spending; it never runs a live request uncapped.
   */
  readonly capUsd?: number;
  /** The run id the caller wants, when the runner lets it be chosen. Absent means the runner names it. */
  readonly runId?: string;
  /**
   * Where the caller wants the runner's native files: a directory the runner creates if needed and
   * writes its run directory inside, as it would inside its own runs directory. Absent means the
   * adapter's own default location (a project's usual runs directory); an adapter with no default
   * throws a `RunRefusedError`.
   */
  readonly output?: string;
  /**
   * Present if and only if `mode` is `replay`, and then not empty: native locations of earlier runs,
   * opaque strings the adapter understands (for a runner that keeps run directories, their paths),
   * which the replay may take its results from. Assay has already imported each through the adapter's
   * `import`, so the evidence they hold is stored, which the replayed observations' `derivedFrom`
   * links need. An adapter handed a replay request with none throws a `RunRefusedError`.
   */
  readonly replayFrom?: readonly string[];
  /** Adapter-specific options as plain JSON; Assay does not interpret them. */
  readonly options: Json;
  /** Aborted when the person interrupts the run. The runner stops, keeps what it captured, and reports `interrupted`. */
  readonly signal?: AbortSignal;
}

/** What `run` returns: where the native files are and how the run ended, never records. */
export interface RunOutput {
  readonly outcome: RunOutcome;
  /**
   * Where the native files are: one location per run directory, each one `import` accepts, as
   * absolute paths (or whatever `import` takes as `location`). A completed run reports at least one.
   * An interrupted or failed run reports what the runner captured: with `capture: "incremental"`
   * whatever it had written when it stopped (possibly none), and with `capture: "end_of_run"` none,
   * because that runner persists evidence only when a run completes.
   */
  readonly locations: readonly string[];
  /** Plain data the adapter chooses to report (the run's id, counts, what the runner printed); shown, never interpreted. */
  readonly summary: Json;
  /** Things the person should know, in plain words. */
  readonly warnings: readonly string[];
  /** Why the run did not complete. Required for `interrupted` and `failed`. */
  readonly reason?: string;
  /**
   * Calls, tokens, and cost the runner reports for this run, present if and only if the adapter
   * declares that `run` can spend (zero calls included). A mock or replay run bills nothing, so its
   * cost is `not_billed`. A call dispatched whose outcome is not known makes the cost `unknown` with
   * the reason; unknown is never zero.
   */
  readonly usage?: OperationUsage;
}

/**
 * Thrown by an adapter's `run` when the project's own rules forbid the run, or it cannot honor the
 * request (a spend cap it cannot hold, a replay with nothing to replay from, a suite it does not
 * know), before anything was run.
 */
export class RunRefusedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`run refused by the adapter: ${reason}`);
    this.name = "RunRefusedError";
    this.reason = reason;
  }
}

/** Matches by name as well as class so an adapter built against another copy of this package is recognised. */
export function isRunRefused(error: unknown): error is RunRefusedError {
  return error instanceof RunRefusedError || (error instanceof Error && error.name === "RunRefusedError");
}

/**
 * The modes an adapter's `run` offers, from its declaration: `mock` and `replay` when the adapter's
 * evidence can carry that origin, and `live` only when `run` declares that it can spend and the
 * evidence can carry the live origin. An adapter with no `run` offers none.
 */
export function offeredRunModes(adapter: Pick<Adapter, "capabilities">): RunMode[] {
  const declaration = adapter.capabilities?.operations?.run;
  const origins: readonly string[] = adapter.capabilities?.origins ?? [];
  if (declaration === undefined) return [];
  return RUN_MODES.filter((mode) =>
    mode === "live" ? declaration.canSpend === true && origins.includes("live") : origins.includes(mode),
  );
}

/**
 * The dispatch gate for a run: only a live request can spend, so a mock or replay request is judged
 * as one that cannot, and a live request needs explicit authorization, a positive cap the user
 * supplied, and the adapter's declared support for the project's spend control. Every reason that
 * applies is reported together. `permission` is the store's and the project's (restriction); it is
 * always required. Pure.
 */
export function runDispatchDecision(input: {
  readonly declaration: RunDeclaration;
  readonly mode: RunMode;
  readonly permission: Permission;
  readonly spend?: { readonly authorized: boolean; readonly capUsd?: number } | undefined;
  /** Hosted destinations the project has enabled, by name. Default none. */
  readonly optedInDestinations?: readonly string[];
}): DispatchDecision {
  const { declaration, mode } = input;
  const declared = declaration.destination;
  const destination: Destination =
    declared === undefined || declared.kind === "local"
      ? { kind: "local" }
      : {
          kind: "hosted",
          name: declared.name,
          optedIn: (input.optedInDestinations ?? []).includes(declared.name),
        };
  const live = mode === "live";
  return evaluateDispatch({
    operation: "run",
    permission: input.permission,
    destination,
    canSpend: live,
    spend: {
      authorized: live && input.spend?.authorized === true,
      projectControl: declaration.spendControl === "supported" ? "supported" : "unsupported",
      capRequired: true,
      ...(live && input.spend?.capUsd !== undefined ? { capUsd: input.spend.capUsd } : {}),
    },
  });
}

export type ParsedRunOutput =
  | {
      readonly ok: true;
      readonly outcome: RunOutcome;
      /** Every location the adapter reported. */
      readonly locations: readonly string[];
      /**
       * The locations Assay imports: all of them for a completed run, those reported for an
       * unfinished run only when the adapter captures incrementally, none otherwise.
       */
      readonly importable: readonly string[];
      readonly summary: Json;
      readonly warnings: readonly string[];
      /** What Assay noticed beyond the adapter's own warnings (reported locations it did not import, cost over the cap). */
      readonly notes: readonly string[];
      readonly reason: string | undefined;
      readonly usage: OperationUsage | undefined;
    }
  | { readonly ok: false; readonly problems: readonly string[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isJson = (value: unknown): value is Json => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  return isObject(value) && Object.values(value).every(isJson);
};

const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * Checks what an adapter returned from `run`, reports every problem, and works out which of the
 * reported locations Assay imports. Pure; Assay calls it before importing anything, and the
 * conformance suite calls it on an adapter's output.
 *
 * - The outcome is `completed`, `interrupted`, or `failed`; interrupted and failed state a reason.
 * - `locations` is a list of distinct non-blank strings; a completed run reports at least one.
 * - `summary` is plain JSON and `warnings` a list of non-blank strings.
 * - `usage` is present if and only if the adapter declares that `run` can spend, and is a valid usage
 *   by the rules of the attempt record. A request that is not live bills nothing, so its usage cost
 *   must be `not_billed`.
 * - With `capture: "end_of_run"` an unfinished run captured nothing: any location reported for it is
 *   not imported, and that is noted.
 */
export function parseRunOutput(
  request: Pick<RunRequest, "mode" | "capUsd">,
  declaration: RunDeclaration,
  capture: "incremental" | "end_of_run",
  output: unknown,
): ParsedRunOutput {
  if (!isObject(output)) return { ok: false, problems: ["run must return an object"] };
  const problems: string[] = [];
  const outcome = output.outcome;
  if (!(RUN_OUTCOMES as readonly unknown[]).includes(outcome)) {
    problems.push(`outcome must be one of ${RUN_OUTCOMES.join(", ")}`);
  }
  const locations: unknown = output.locations;
  const reported: string[] = [];
  if (!Array.isArray(locations)) {
    problems.push("locations must be a list of native locations");
  } else {
    for (const location of locations) {
      if (!nonBlank(location)) problems.push("every location must be a non-blank string");
      else if (reported.includes(location))
        problems.push(`location ${JSON.stringify(location)} is reported twice`);
      else reported.push(location);
    }
    if (outcome === "completed" && reported.length === 0) {
      problems.push("a completed run must report where its native files are (locations is empty)");
    }
  }
  if (!isJson(output.summary)) problems.push("summary must be plain JSON data");
  const warnings: unknown = output.warnings;
  if (!Array.isArray(warnings) || !warnings.every(nonBlank)) {
    problems.push("warnings must be a list of non-blank strings");
  }
  const reason = output.reason;
  if (reason !== undefined && !nonBlank(reason))
    problems.push("reason must be a non-blank string when given");
  if ((outcome === "interrupted" || outcome === "failed") && !nonBlank(reason)) {
    problems.push(`a run that ${outcome === "failed" ? "failed" : "was interrupted"} must say why (reason)`);
  }

  const notes: string[] = [];
  const usage = output.usage;
  if (usage !== undefined) {
    for (const problem of operationUsageProblems(usage)) problems.push(`usage ${problem}`);
  }
  if (declaration.canSpend) {
    if (usage === undefined)
      problems.push("the adapter can spend, so run must report its usage (zero calls included)");
  } else if (usage !== undefined) {
    problems.push("the adapter declares that run cannot spend but reported usage");
  }
  if (usage !== undefined && problems.length === 0) {
    const cost = (usage as OperationUsage).cost;
    if (request.mode !== "live" && cost.basis !== "not_billed") {
      problems.push(`a ${request.mode} run bills nothing, but its usage reports a ${cost.basis} cost`);
    } else if (cost.basis === "billed" && request.capUsd !== undefined && cost.usd > request.capUsd) {
      notes.push(`the runner reported a cost of $${cost.usd} over the cap of $${request.capUsd}`);
    }
  }

  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
  const finished = outcome === "completed";
  const importable = finished || capture === "incremental" ? reported : [];
  if (!finished && capture === "end_of_run" && reported.length > 0) {
    notes.push(
      `the adapter reported ${reported.length} location(s) for a run that did not complete, but it captures only at the end of a completed run; they were not imported`,
    );
  }
  return {
    ok: true,
    outcome: outcome as RunOutcome,
    locations: reported,
    importable,
    summary: output.summary as Json,
    warnings: warnings as string[],
    notes,
    reason: reason as string | undefined,
    usage: usage as OperationUsage | undefined,
  };
}
