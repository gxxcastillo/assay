import type { Refusal, RunMode } from "@assay/adapter-contract";
import type { OperationUsage } from "@assay/records";
import type { AccessDecision } from "@assay/store";
import type { ReplayImport } from "./types";

// Every refusal the library makes is a typed error that says why. A refusal before the runner was
// called runs nothing, and stores nothing except what a replay imported first: the earlier runs it
// draws from are imported before the runner is called, so an error after that point carries them
// (`replayImported`) and they stay stored. An error after the runner was called says what is known
// about spending: the usage the adapter reported when it reported a valid one, and when it reported
// none, whether a live run could have spent (then the spend is unknown, never zero).

/**
 * What an error after the runner was called, or after a replay's sources were imported, knows about
 * what was stored. Empty for anything but a replay.
 */
export interface ReplayKnowledge {
  /** The earlier runs a replay drew from that were imported before the error; they remain stored. */
  readonly replayImported: readonly ReplayImport[];
}

/** How many records the replay sources added to the store (conflicting versions included), for a caller to say. */
export function replayRecordsAdded(imported: readonly ReplayImport[]): number {
  return imported.reduce((sum, r) => sum + r.report.stored + r.report.conflicts, 0);
}

/** The request itself is malformed (an unknown mode, a blank suite, a cap that is not positive). Nothing was read or run. */
export class InvalidRunRequestError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`the run request is not valid: ${problems.join("; ")}`);
    this.name = "InvalidRunRequestError";
    this.problems = problems;
  }
}

/** The adapter does not offer `run`, so there is nothing to delegate to. */
export class RunNotOfferedError extends Error {
  readonly adapter: string;

  constructor(adapter: string) {
    super(`adapter ${JSON.stringify(adapter)} does not offer run, so Assay cannot delegate a run to it`);
    this.name = "RunNotOfferedError";
    this.adapter = adapter;
  }
}

/** The adapter's `run` does not offer the mode asked for (declared origins, or no live mode because it cannot spend). */
export class RunModeNotOfferedError extends Error {
  readonly adapter: string;
  readonly mode: RunMode;
  readonly offered: readonly RunMode[];

  constructor(adapter: string, mode: RunMode, offered: readonly RunMode[]) {
    super(
      `adapter ${JSON.stringify(adapter)} does not offer ${mode} runs (it offers ${offered.length === 0 ? "none" : offered.join(", ")})`,
    );
    this.name = "RunModeNotOfferedError";
    this.adapter = adapter;
    this.mode = mode;
    this.offered = offered;
  }
}

/** Why the permission check said no, kept apart so a caller can tell them. */
export interface PermissionDenial {
  /** The store is restricted. */
  readonly restriction?: Extract<AccessDecision, { allowed: false }>;
  /** Run reads no protocol from the evidence, so this is always empty; it is here so a refusal is shaped like a reassessment's. */
  readonly protocol: readonly { readonly where: string; readonly reason: string }[];
}

/**
 * The dispatch gate refused. `refusals` holds every reason that applies, together (permission,
 * destination opt-in, spend authorization, spend cap, spend control), each with its check.
 */
export class RunDispatchRefusedError extends Error {
  readonly operation = "run";
  readonly refusals: readonly Refusal[];
  readonly denial: PermissionDenial;

  constructor(refusals: readonly Refusal[], denial: PermissionDenial) {
    super(`run refused: ${refusals.map((r) => r.reason).join("; ")}`);
    this.name = "RunDispatchRefusedError";
    this.refusals = refusals;
    this.denial = denial;
  }

  /** The project is restricted. */
  get restricted(): boolean {
    return this.denial.restriction !== undefined;
  }

  /** A run reads no protocol from the evidence. */
  get protocolRefused(): boolean {
    return false;
  }
}

/** What an error knows once the runner was called: the money, where its files are, and what a replay had imported. */
export type AfterRunner = SpendKnowledge & ReplayKnowledge & { readonly locations: readonly string[] };

/** What is known about the money, once the runner was called. */
export interface SpendKnowledge {
  /** What the adapter reported it used, when it reported something valid. */
  readonly usage: OperationUsage | undefined;
  /**
   * True when a live run was dispatched and no valid usage is known: calls may have been made and
   * their cost is unknown. It is never zero.
   */
  readonly spendUnknown: boolean;
}

/**
 * An earlier run the replay was told to draw from cannot be taken into the history: its adapter
 * `import` threw, what it yielded is not acceptable (a record that is not valid, not exactly one
 * source record, an operation already stated on it), or it conflicts with evidence already stored.
 * Nothing was run. Every location is read and judged before any is written, so a location that cannot
 * be read or is not acceptable leaves the store as it was; a conflict is found by the store when it
 * takes the records, so the earlier runs imported up to and including that one (`replayImported`) stay
 * stored, and a conflicting version is kept beside the first, never overwritten.
 */
export class ReplaySourceError extends Error implements ReplayKnowledge {
  readonly location: string;
  readonly problems: readonly string[];
  /** Records of this location that conflict with evidence already stored under the same identity. */
  readonly conflicts: number;
  readonly replayImported: readonly ReplayImport[];

  constructor(
    location: string,
    why: { readonly problems: readonly string[]; readonly conflicts?: number; readonly cause?: unknown },
    replayImported: readonly ReplayImport[] = [],
  ) {
    super(
      `cannot import ${location}, which the replay was told to replay from: ${why.problems.join("; ")}`,
      why.cause === undefined ? undefined : { cause: why.cause },
    );
    this.name = "ReplaySourceError";
    this.location = location;
    this.problems = why.problems;
    this.conflicts = why.conflicts ?? 0;
    this.replayImported = replayImported;
  }
}

/**
 * The adapter refused a replay request (its own `RunRefusedError`) after the earlier runs it draws
 * from had been imported. Those stay stored; `cause` is the adapter's refusal. A refusal of any other
 * request reaches the caller as the adapter's own `RunRefusedError`, unchanged.
 */
export class ReplayRefusedError extends Error implements ReplayKnowledge {
  readonly reason: string;
  readonly replayImported: readonly ReplayImport[];

  constructor(cause: Error & { readonly reason?: unknown }, replayImported: readonly ReplayImport[]) {
    super(cause.message, { cause });
    this.name = "ReplayRefusedError";
    this.reason = typeof cause.reason === "string" ? cause.reason : cause.message;
    this.replayImported = replayImported;
  }
}

/**
 * The adapter's `run` threw (other than its own refusal). Nothing is known about what it did: any
 * native files it wrote are where it writes them (under `output` when one was named) and were not
 * imported, and for a live run its spend is unknown.
 */
export class RunnerFailedError extends Error implements SpendKnowledge, ReplayKnowledge {
  readonly adapter: string;
  readonly mode: RunMode;
  readonly output: string | undefined;
  readonly usage = undefined;
  readonly spendUnknown: boolean;
  readonly replayImported: readonly ReplayImport[];

  constructor(
    adapter: string,
    mode: RunMode,
    output: string | undefined,
    cause: unknown,
    replayImported: readonly ReplayImport[] = [],
  ) {
    super(
      `the runner of adapter ${JSON.stringify(adapter)} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "RunnerFailedError";
    this.adapter = adapter;
    this.mode = mode;
    this.output = output;
    this.spendUnknown = mode === "live";
    this.replayImported = replayImported;
  }
}

/** The adapter returned something that is not a well-formed result of a run. The runner had run; none of its files were imported (a replay's earlier runs stay: `replayImported`). */
export class InvalidRunOutputError extends Error implements SpendKnowledge, ReplayKnowledge {
  readonly adapter: string;
  readonly problems: readonly string[];
  readonly usage: OperationUsage | undefined;
  readonly spendUnknown: boolean;
  /** The native locations the adapter reported, when it reported strings, so the person can find the files. */
  readonly locations: readonly string[];
  readonly replayImported: readonly ReplayImport[];

  constructor(adapter: string, problems: readonly string[], know: AfterRunner) {
    const shown = problems.slice(0, 5).join("; ");
    const more = problems.length > 5 ? `; and ${problems.length - 5} more` : "";
    super(`adapter ${JSON.stringify(adapter)} returned a run result Assay cannot accept: ${shown}${more}`);
    this.name = "InvalidRunOutputError";
    this.adapter = adapter;
    this.problems = problems;
    this.usage = know.usage;
    this.spendUnknown = know.spendUnknown;
    this.locations = know.locations;
    this.replayImported = know.replayImported;
  }
}

/**
 * The runner finished but what it left cannot be taken into the history: its files could not be
 * imported (the adapter's `import` threw), or the records are not acceptable for this request (a
 * mock request that made a live call, a source that is not one source record). None of the runner's
 * records were stored (a replay's earlier runs, imported before, stay: `replayImported`); the files
 * are where the runner wrote them and `assay import` can be tried on them directly.
 */
export class RunEvidenceNotImportedError extends Error implements SpendKnowledge, ReplayKnowledge {
  readonly adapter: string;
  readonly location: string | undefined;
  readonly problems: readonly string[];
  readonly usage: OperationUsage | undefined;
  readonly spendUnknown: boolean;
  readonly locations: readonly string[];
  readonly replayImported: readonly ReplayImport[];

  constructor(
    adapter: string,
    problems: readonly string[],
    where: { readonly location?: string; readonly cause?: unknown },
    know: AfterRunner,
  ) {
    super(
      `the run's files from adapter ${JSON.stringify(adapter)} cannot be imported${where.location === undefined ? "" : ` (${where.location})`}: ${problems.join("; ")}`,
      where.cause === undefined ? undefined : { cause: where.cause },
    );
    this.name = "RunEvidenceNotImportedError";
    this.adapter = adapter;
    this.location = where.location;
    this.problems = problems;
    this.usage = know.usage;
    this.spendUnknown = know.spendUnknown;
    this.locations = know.locations;
    this.replayImported = know.replayImported;
  }
}

/** The records were valid but the store could not take them. None of the runner's records were stored (a replay's earlier runs stay: `replayImported`); the runner had already run. */
export class RunNotStoredError extends Error implements SpendKnowledge, ReplayKnowledge {
  readonly adapter: string;
  readonly usage: OperationUsage | undefined;
  readonly spendUnknown: boolean;
  readonly locations: readonly string[];
  readonly replayImported: readonly ReplayImport[];

  constructor(adapter: string, cause: unknown, know: AfterRunner) {
    super(
      `the run from adapter ${JSON.stringify(adapter)} could not be stored: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "RunNotStoredError";
    this.adapter = adapter;
    this.usage = know.usage;
    this.spendUnknown = know.spendUnknown;
    this.locations = know.locations;
    this.replayImported = know.replayImported;
  }
}
