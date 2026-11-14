import type { AnyRecord, Known, Metric, Origin } from "@assay/records";
import type { AssessOutput, AssessRequest } from "./assess";
import type { RunOutput, RunRequest } from "./run";

// The adapter contract: what a project-owned adapter declares and does. This file holds types, one
// constant, and a few small pure helpers. It imports only types from @assay/records, so depending on
// it adds no runtime weight: no database, no store, no file access. (`assess.ts` also holds the pure
// checks applied to what `assess` returns; they use `@assay/records`, which has no dependencies.)

/**
 * The version of this contract. An adapter states the version it was written against in
 * `contractVersion`. A change to the interface that an existing adapter could not satisfy raises it;
 * `defineAdapter` refuses an adapter whose declared version is not in `SUPPORTED_CONTRACT_VERSIONS`.
 */
export const CONTRACT_VERSION = 1;
export const SUPPORTED_CONTRACT_VERSIONS: readonly number[] = [1];

/** What a scenario digest covers, as the project says. */
export type DigestCoverage = "input" | "expectation" | "dataset_context";

/** An operation an adapter can offer. `import` is always offered; `assess` and `run` have a method each, present if and only if declared. */
export type OperationName = "import" | "assess" | "run";

export interface OperationDeclaration {
  /** Whether the operation can spend money. Assay requires explicit authorization before dispatching one that can. */
  readonly canSpend: boolean;
}

/** Where an operation sends the evidence it is given. Absent means local: nothing leaves the machine. */
export type OperationDestination =
  { readonly kind: "local" } | { readonly kind: "hosted"; readonly name: string };

/**
 * What an adapter declares about `assess` or `run`, so the dispatch gate can be fed before anything runs.
 *
 * - `canSpend`: the operation can spend money (a model-based judge; a runner that can make live,
 *   billed calls). Authorization is then required. For `run`, only a live request can spend: mock and
 *   replay never bill, and a `run` that declares `canSpend: false` offers no live mode at all.
 * - `spendControl`: required when `canSpend` is true, and meaningless otherwise. `supported` says the
 *   adapter honors the project's own spend control (a cap); `unsupported` says it cannot, in which case
 *   Assay refuses to dispatch it rather than run it uncapped.
 * - `destination`: where the evidence goes while the operation runs. Default local. A hosted
 *   destination needs the project's opt-in for that destination before Assay dispatches.
 */
export interface AssessDeclaration extends OperationDeclaration {
  readonly spendControl?: "supported" | "unsupported";
  readonly destination?: OperationDestination;
}

/** What an adapter declares about `run`; the same fields as `assess` (see `AssessDeclaration`). */
export type RunDeclaration = AssessDeclaration;

/**
 * What an adapter can do and the evidence it can carry. Declared up front so Assay can refuse an
 * operation the adapter cannot honor, instead of discovering the limit part-way through.
 */
export interface AdapterCapabilities {
  /**
   * The operations offered. `import` is always offered and never spends: it reads saved files.
   * `assess` is offered if and only if the adapter has an `assess` method, and `run` if and only if
   * it has a `run` method (`defineAdapter` checks both directions). An import-only adapter declares
   * neither.
   */
  readonly operations: {
    readonly import: { readonly canSpend: false };
    readonly assess?: AssessDeclaration;
    readonly run?: RunDeclaration;
  };
  /** The execution origins the adapter's evidence can carry. */
  readonly origins: readonly Origin[];
  /** Whether the source system persists evidence as it goes, or only at the end of a successful run. */
  readonly capture: "incremental" | "end_of_run";
  /**
   * What the source's scenario digests cover. `missing` when the adapter cannot say, in which case
   * input equivalence between runs is reported as unknown.
   */
  readonly scenarioDigestCovers: Known<readonly DigestCoverage[]>;
}

/**
 * The adapter supplies a metric's meaning; the source usually has only a bare number. The values
 * come from the records the adapter emits; this is the one place their name, unit, direction of
 * improvement, and aggregation are stated.
 */
export type MetricDeclaration = Omit<Metric, "value">;

export interface ImportRequest {
  /** The Assay project the records belong to. Every emitted record carries it. */
  readonly project: string;
  /** Where to read: a path to the source (a run directory, for example). */
  readonly location: string;
  /**
   * When the import happens (ISO 8601 with a time zone), for the source record's attempt metadata.
   * Supplied by the caller so that an adapter reads no clock and emits the same evidence every time.
   */
  readonly importedAt: string;
}

export interface ImportOutput {
  /** The source version that was read (one of `Adapter.sourceVersions`), for display. */
  readonly sourceVersion: string;
  /**
   * Plain records, in dependency order. The store validates and writes them; an adapter never
   * touches the store. Exactly one is the `source` record, and every other record links to it.
   */
  readonly records: readonly AnyRecord[];
}

/**
 * A project's adapter. It lives in the consuming repository, translates that project's native files
 * into Assay records, and keeps the project's own evaluators and spend controls.
 *
 * What an `import` must do, beyond emitting valid records:
 *
 * - Identity. Name each record by the source system's own identity (for a source that names trials by
 *   run, arm, scenario, and repetition, those four), never by a generated id, a path, or a time, so reading the
 *   same source from another location yields the same evidence. Physical locations belong in
 *   `locator` fields, which are outside the content digest.
 * - Honesty about gaps. Where the source lacks something (a legacy shape with no run header), emit
 *   `missing(reason)`, never a blank or a guess. Unknown cost is `unknown`, never zero.
 * - Scorer attribution. For assessments that were imported, the run header's `git.commit` is the only
 *   scorer attribution available; carry it as the evaluator's `scorerCommit`.
 * - Warnings. Turn run-header fields that say results are not evidence about the system (an unsigned
 *   question bank, a dirty working tree) into run `warnings`, so they travel with the run.
 * - Versions. Refuse a source version not in `sourceVersions` with `UnsupportedSourceVersionError`
 *   (see `requireSupportedSourceVersion`) before reading anything else from it.
 * - Determinism. Emit equal records for equal sources: no clock, randomness, or enumeration order
 *   that varies.
 */
export interface Adapter {
  /** The adapter's name, recorded on each import attempt. */
  readonly name: string;
  /** The adapter's own version, recorded on each import attempt. */
  readonly version: string;
  /** The contract version this adapter was written against. */
  readonly contractVersion: number;
  /** The source system's name, recorded as `source.system`. */
  readonly system: string;
  /**
   * The source versions this adapter reads, as text (a header's `schemaVersion`, or `"legacy"` for a
   * shape that has no header). Anything else is refused explicitly.
   */
  readonly sourceVersions: readonly string[];
  readonly capabilities: AdapterCapabilities;
  /** Every metric the adapter emits, with its meaning. */
  readonly metrics: readonly MetricDeclaration[];
  /** Reads a source and yields its records. Never writes to the source or to a store. */
  import(request: ImportRequest): Promise<ImportOutput>;
  /**
   * Present if and only if `capabilities.operations.assess` is declared. Scores saved outputs that
   * Assay has already verified and returns the records of a NEW assessment (see `AssessRequest` and
   * `AssessOutput`). It never touches the store or the source files, never mutates what it was
   * given, never reads a clock (the caller supplies `assessedAt`), and is deterministic when its
   * scorer is. A project whose rules forbid the reassessment throws an `AssessRefusedError`.
   */
  assess?(request: AssessRequest): Promise<AssessOutput>;
  /**
   * Present if and only if `capabilities.operations.run` is declared. Delegates to the project's own
   * runner (see `RunRequest` and `RunOutput`): the runner writes its native files, as it does when it
   * is used directly, and `run` says where they are and how the run ended. It never touches the store
   * and returns no records: Assay reads the files back through `import`, so a delegated run and a
   * direct import of the same files are the same evidence. It honors the request's mode (a mock or
   * replay request never makes a live call) and its cap, and throws a `RunRefusedError` when the
   * project's own rules forbid the run before anything was run.
   */
  run?(request: RunRequest): Promise<RunOutput>;
}

// ---------------------------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------------------------

/** The adapter was written against a contract version this build of Assay does not support. */
export class IncompatibleContractError extends Error {
  readonly adapter: string;
  readonly declared: unknown;
  readonly supported: readonly number[];

  constructor(adapter: string, declared: unknown, supported: readonly number[]) {
    super(
      `adapter ${JSON.stringify(adapter)} declares contract version ${JSON.stringify(declared)}; this build supports ${supported.join(", ")}. Update the adapter or the Assay it runs against so the two agree`,
    );
    this.name = "IncompatibleContractError";
    this.adapter = adapter;
    this.declared = declared;
    this.supported = supported;
  }
}

/** The adapter's declaration is malformed. `problems` names each one. */
export class InvalidAdapterError extends Error {
  readonly adapter: string;
  readonly problems: readonly string[];

  constructor(adapter: string, problems: readonly string[]) {
    super(`adapter ${JSON.stringify(adapter)} is not a valid adapter: ${problems.join("; ")}`);
    this.name = "InvalidAdapterError";
    this.adapter = adapter;
    this.problems = problems;
  }
}

/** The source declares a version the adapter does not read. Nothing from it was interpreted. */
export class UnsupportedSourceVersionError extends Error {
  readonly adapter: string;
  readonly found: string | undefined;
  readonly supported: readonly string[];

  constructor(adapter: string, found: string | undefined, supported: readonly string[]) {
    super(
      `adapter ${JSON.stringify(adapter)} does not read source version ${found === undefined ? "(none stated)" : JSON.stringify(found)}; it reads ${supported.join(", ")}`,
    );
    this.name = "UnsupportedSourceVersionError";
    this.adapter = adapter;
    this.found = found;
    this.supported = supported;
  }
}

/** The source is of a supported version but is malformed or inconsistent. */
export class SourceFormatError extends Error {
  readonly location: string;

  constructor(location: string, message: string) {
    super(`cannot read ${location}: ${message}`);
    this.name = "SourceFormatError";
    this.location = location;
  }
}

/**
 * Whether a thrown value is an `UnsupportedSourceVersionError`. Matches by name as well as class so
 * an adapter built against another copy of this package is still recognised.
 */
export function isUnsupportedSourceVersion(error: unknown): error is UnsupportedSourceVersionError {
  return (
    error instanceof UnsupportedSourceVersionError ||
    (error instanceof Error && error.name === "UnsupportedSourceVersionError")
  );
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/**
 * Returns `found` when the adapter reads that source version and otherwise throws an
 * `UnsupportedSourceVersionError`. Call it with whatever the source states (`undefined` when it
 * states nothing and is not a recognised legacy shape).
 */
export function requireSupportedSourceVersion(
  adapter: Pick<Adapter, "name" | "sourceVersions">,
  found: string | number | undefined,
): string {
  const text = found === undefined ? undefined : String(found);
  if (text === undefined || !adapter.sourceVersions.includes(text)) {
    throw new UnsupportedSourceVersionError(adapter.name, text, adapter.sourceVersions);
  }
  return text;
}

const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** Problems with the declaration of `assess` or `run` and its method: declared if and only if implemented. */
function spendingOperationProblems(
  name: "assess" | "run",
  declared: AssessDeclaration | undefined,
  method: unknown,
): string[] {
  const problems: string[] = [];
  if (declared === undefined || typeof declared !== "object") {
    if (typeof method === "function") {
      problems.push(`the adapter has a ${name} method but capabilities.operations.${name} is not declared`);
    }
    return problems;
  }
  if (typeof method !== "function") {
    problems.push(`capabilities.operations.${name} is declared, so ${name} must be a function`);
  }
  if (
    declared.canSpend === true &&
    declared.spendControl !== "supported" &&
    declared.spendControl !== "unsupported"
  ) {
    problems.push(
      `capabilities.operations.${name} can spend, so spendControl must be "supported" or "unsupported"`,
    );
  }
  if (
    declared.spendControl !== undefined &&
    declared.spendControl !== "supported" &&
    declared.spendControl !== "unsupported"
  ) {
    problems.push(`capabilities.operations.${name}.spendControl must be "supported" or "unsupported"`);
  }
  const destination = declared.destination as { kind?: unknown; name?: unknown } | undefined;
  if (destination !== undefined) {
    if (destination.kind === "hosted") {
      if (!nonBlank(destination.name)) {
        problems.push(`capabilities.operations.${name}.destination is hosted and must name the destination`);
      }
    } else if (destination.kind !== "local") {
      problems.push(`capabilities.operations.${name}.destination.kind must be "local" or "hosted"`);
    }
  }
  return problems;
}

/** Problems with an adapter's declaration, empty when it is well formed. Does not check the contract version. */
export function adapterProblems(adapter: Adapter): string[] {
  const problems: string[] = [];
  if (!nonBlank(adapter.name)) problems.push("name must be a non-blank string");
  if (!nonBlank(adapter.version)) problems.push("version must be a non-blank string");
  if (!nonBlank(adapter.system)) problems.push("system must be a non-blank string");
  if (typeof adapter.import !== "function") problems.push("import must be a function");
  if (!Array.isArray(adapter.sourceVersions) || adapter.sourceVersions.length === 0) {
    problems.push("sourceVersions must list at least one source version the adapter reads");
  } else if (!adapter.sourceVersions.every(nonBlank)) {
    problems.push("sourceVersions must be non-blank strings");
  }
  const capabilities = adapter.capabilities as AdapterCapabilities | undefined;
  if (capabilities === undefined || typeof capabilities !== "object") {
    problems.push("capabilities must be declared");
    return problems;
  }
  const operations = capabilities.operations as Partial<AdapterCapabilities["operations"]> | undefined;
  if (operations === undefined || operations.import === undefined) {
    problems.push("capabilities.operations must offer import");
  } else if ((operations.import as { canSpend: unknown }).canSpend !== false) {
    problems.push("capabilities.operations.import.canSpend must be false: importing reads saved files");
  }
  for (const name of ["assess", "run"] as const) {
    const declared = operations?.[name];
    if (declared !== undefined && typeof declared.canSpend !== "boolean") {
      problems.push(`capabilities.operations.${name}.canSpend must be true or false`);
    }
    problems.push(...spendingOperationProblems(name, declared, adapter[name]));
  }
  const run = operations?.run;
  if (run !== undefined && typeof run === "object" && Array.isArray(capabilities.origins)) {
    if (run.canSpend === true && !capabilities.origins.includes("live")) {
      problems.push(
        "capabilities.operations.run can spend, so capabilities.origins must include live: the evidence of a live run carries that origin",
      );
    }
    if (!capabilities.origins.some((o) => o === "mock" || o === "replay") && run.canSpend !== true) {
      problems.push(
        "capabilities.operations.run offers no mode: it cannot spend, so it offers no live mode, and capabilities.origins lists neither mock nor replay",
      );
    }
  }
  if (!Array.isArray(capabilities.origins) || capabilities.origins.length === 0) {
    problems.push("capabilities.origins must list the origins the adapter's evidence can carry");
  } else if (!capabilities.origins.every((o) => o === "live" || o === "mock" || o === "replay")) {
    problems.push("capabilities.origins may contain only live, mock, and replay");
  }
  if (capabilities.capture !== "incremental" && capabilities.capture !== "end_of_run") {
    problems.push('capabilities.capture must be "incremental" or "end_of_run"');
  }
  const covers = capabilities.scenarioDigestCovers as Known<readonly string[]> | undefined;
  if (covers === undefined || (covers.state !== "known" && covers.state !== "missing")) {
    problems.push("capabilities.scenarioDigestCovers must be known(...) or missing(reason)");
  } else if (covers.state === "known" && covers.value.length === 0) {
    problems.push("capabilities.scenarioDigestCovers is known but empty; use missing(reason) when unsure");
  }
  if (!Array.isArray(adapter.metrics)) problems.push("metrics must list every metric the adapter emits");
  else {
    const seen = new Set<string>();
    for (const metric of adapter.metrics) {
      if (!nonBlank(metric.name)) problems.push("every metric needs a name");
      else if (seen.has(metric.name))
        problems.push(`metric ${JSON.stringify(metric.name)} is declared twice`);
      else seen.add(metric.name);
    }
  }
  return problems;
}

/**
 * Checks an adapter against this contract and returns it unchanged. Throws an
 * `IncompatibleContractError` when it declares a contract version this build does not support, and an
 * `InvalidAdapterError` listing every problem when its declaration is malformed.
 */
export function defineAdapter<A extends Adapter>(adapter: A): A {
  if (!SUPPORTED_CONTRACT_VERSIONS.includes(adapter.contractVersion)) {
    throw new IncompatibleContractError(adapter.name, adapter.contractVersion, SUPPORTED_CONTRACT_VERSIONS);
  }
  const problems = adapterProblems(adapter);
  if (problems.length > 0) throw new InvalidAdapterError(adapter.name, problems);
  return adapter;
}
