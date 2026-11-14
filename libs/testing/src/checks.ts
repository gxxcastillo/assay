import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  assessCoverageProblems,
  defineAdapter,
  isRunRefused,
  isUnsupportedSourceVersion,
  offeredRunModes,
  parseAssessOutput,
  parseRunOutput,
  runDispatchDecision,
} from "@assay/adapter-contract";
import type {
  Adapter,
  AssessOutput,
  AssessRequest,
  AssessedTrial,
  EvaluatorReference,
  ImportOutput,
  RunRequest,
} from "@assay/adapter-contract";
import { readArtifact } from "@assay/artifacts";
import { canonicalJson, digestJson, recordId, validateRecord } from "@assay/records";
import type {
  AnyRecord,
  ArtifactRecord,
  AssessmentRecord,
  Json,
  ObservationKey,
  RunKey,
  SourceRecord,
} from "@assay/records";
import { openStore } from "@assay/store";
import type { Store } from "@assay/store";
import { importFromAdapter } from "./import-from-adapter";

// The conformance checks any adapter must pass. They run an adapter against a source the adapter's
// own repository supplies and a real store in a temp directory; nothing is mocked.

/** A valid source an adapter's repository supplies, and the identities an import of it must preserve. */
export interface ConformanceSource {
  /** Where to read the source (a directory or file the adapter accepts). Its base name must not depend on where it was written. */
  readonly location: string;
  /** The runs the source holds. */
  readonly runs: readonly RunKey[];
  /** Every observation the source holds, by the identity the source system gives it. */
  readonly observations: readonly ObservationKey[];
}

export interface ConformanceFixtures {
  /** Writes a valid source of a supported version under `directory` (empty, fresh) and describes it. */
  valid(directory: string): ConformanceSource | Promise<ConformanceSource>;
  /** Writes a source that states a version the adapter does not support, under `directory`, and returns its location. */
  unsupportedVersion(directory: string): string | Promise<string>;
  /**
   * Changes a source in place so that its content differs while its identities stay the same. When
   * given, the suite also checks that the altered copy is kept as a conflict.
   */
  alter?(location: string): void | Promise<void>;
  /**
   * Required when the adapter declares `assess`: which scorer to ask for (and, optionally, the
   * settings), so the suite can rescore the valid source it imports.
   */
  readonly assess?: { readonly evaluator: EvaluatorReference; readonly settings?: Json };
  /**
   * Required when the adapter declares `run`: a suite its runner can run in mock mode (no spend, no
   * network) and the adapter-specific options that make the run small and quick. The suite and options
   * are invented data like every other fixture.
   */
  readonly run?: { readonly suite: string; readonly options?: Json };
}

export const CHECK_NAMES = [
  "declares a compatible contract and capabilities",
  "emits valid records",
  "preserves source identities",
  "keeps its records within its declaration",
  "refuses unknown source versions",
  "reimport is a no-op",
  "reads the same source from two locations as one execution",
  "emits the same records every time",
  "keeps an altered copy as a conflict",
] as const;
export type ImportCheckName = (typeof CHECK_NAMES)[number];

/** Registered only for an adapter that declares `assess`; an import-only adapter has exactly the checks above. */
export const ASSESS_CHECK_NAMES = [
  "assess returns records the store accepts",
  "assess is deterministic for equal input",
  "assess never mutates the evidence it is given",
  "assess refuses altered evidence",
  "assess accounts for every trial it was handed",
  "assess emits a new assessment with its own evaluator identity",
  "assess honors the declared canSpend",
] as const;
export type AssessCheckName = (typeof ASSESS_CHECK_NAMES)[number];

/** Registered only for an adapter that declares `run`. None of them makes a live call or spends. */
export const RUN_CHECK_NAMES = [
  "run is declared consistently",
  "a mock run completes and its output imports as a direct import would",
  "a live request is refused before the runner is called unless it is authorized, capped, and supported",
  "a replay request with nothing to replay from is refused",
] as const;
export type RunCheckName = (typeof RUN_CHECK_NAMES)[number];
export type CheckName = ImportCheckName | AssessCheckName | RunCheckName;

/**
 * The checks that apply to an adapter: the import checks, the assess checks when it declares
 * `assess`, and the run checks when it declares `run`.
 */
export const checkNamesFor = (adapter: Adapter): readonly CheckName[] => [
  ...CHECK_NAMES,
  ...(adapter.capabilities?.operations?.assess === undefined ? [] : ASSESS_CHECK_NAMES),
  ...(adapter.capabilities?.operations?.run === undefined ? [] : RUN_CHECK_NAMES),
];

export interface CheckResult {
  readonly name: CheckName;
  readonly ok: boolean;
  /** What went wrong, one line each. Empty when `ok`. */
  readonly problems: readonly string[];
  /** True when the check does not apply (the fixtures offer no `alter`). */
  readonly skipped: boolean;
}

export interface CheckOptions {
  /** Project id the imports use. Default "conformance". */
  readonly project?: string;
  /** Run only these checks. Default: all. */
  readonly only?: readonly CheckName[];
}

class Session {
  private readonly directories: string[] = [];
  private readonly stores: Store[] = [];
  private tick = 0;

  constructor(
    readonly adapter: Adapter,
    readonly fixtures: ConformanceFixtures,
    readonly project: string,
  ) {}

  directory(): string {
    const made = mkdtempSync(join(tmpdir(), "assay-conformance-"));
    this.directories.push(made);
    return made;
  }

  store(): Store {
    const store = openStore({ project: this.project, path: join(this.directory(), "store.sqlite") });
    this.stores.push(store);
    return store;
  }

  /** A fresh valid source in its own directory. */
  async source(): Promise<ConformanceSource> {
    return this.fixtures.valid(this.directory());
  }

  /** The source at a second physical location: the same files, copied under another directory. */
  copy(location: string): string {
    const parent = this.directory();
    mkdirSync(parent, { recursive: true });
    const target = join(parent, basename(location));
    cpSync(location, target, { recursive: true });
    return target;
  }

  /** Each call gets a later import time, so a result that depends on the clock shows. */
  importedAt(): string {
    return new Date(Date.parse("2030-06-01T00:00:00Z") + 1000 * this.tick++).toISOString();
  }

  read(location: string): Promise<ImportOutput> {
    return this.adapter.import({ project: this.project, location, importedAt: this.importedAt() });
  }

  cleanup(): void {
    for (const store of this.stores) {
      try {
        store.close();
      } catch {
        // already closed
      }
    }
    for (const directory of this.directories) rmSync(directory, { recursive: true, force: true });
  }
}

const sourceOf = (records: readonly AnyRecord[]): SourceRecord[] =>
  records.filter((r): r is SourceRecord => r.kind === "source");

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Check = (session: Session) => Promise<string[]>;

// ---------------------------------------------------------------------------------------------
// What an assess check hands the adapter: the evidence of a valid source, imported into a real store,
// with accessors that read the artifacts from the source's own location (digest-checked).
// ---------------------------------------------------------------------------------------------

interface AssessSetup {
  readonly request: AssessRequest;
  readonly store: Store;
  /** The place the artifacts are read from. */
  readonly root: string;
  /** Every accessor read, and whether it failed. */
  readonly reads: { artifact: string; failed: boolean }[];
}

const textOf = (value: unknown): string => canonicalJson(value);

/** What the adapter was given, minus the accessors, for before-and-after comparison. */
const snapshotOf = (request: AssessRequest): string =>
  textOf({
    run: request.run,
    basis: request.basis,
    settings: request.settings,
    evaluator: request.evaluator,
    trials: request.trials.map((t) => ({
      id: t.id,
      identity: t.identity,
      observation: t.observation,
      judged: t.judged ?? null,
      outputs: t.outputs.map((o) => ({ role: o.role, artifact: o.artifact, record: o.record })),
    })),
  });

/**
 * `isolated`: read the source from a copy of its own, for a check that changes files. Whatever
 * `fixtures.valid` returns, the check then changes only a disposable copy.
 */
async function assessSetup(
  session: Session,
  options: { readonly isolated?: boolean } = {},
): Promise<AssessSetup> {
  const { adapter, fixtures } = session;
  if (fixtures.assess === undefined) {
    throw new Error(
      "the adapter declares assess, so the conformance fixtures must say which scorer to ask for (fixtures.assess)",
    );
  }
  const source = await session.source();
  const location = options.isolated === true ? session.copy(source.location) : source.location;
  const store = session.store();
  await importFromAdapter(store, adapter, { location, importedAt: session.importedAt() });
  const basis =
    store.listAssessments().find((a) => a.record.members.length > 0 && a.record.label === "original") ??
    store.listAssessments().find((a) => a.record.members.length > 0);
  if (basis === undefined) throw new Error("the valid source holds no assessment with members to rescore");
  const runRef = { suite: basis.record.suite, key: basis.record.run };
  const run = store.getRun(runRef)?.evidence;
  if (run === undefined) throw new Error("the valid source's run is not stored");
  const root = store.getVersion(run.id)?.locations[0] ?? location;
  const reads: AssessSetup["reads"] = [];
  const observations = store.listObservations({
    run: runRef,
    ...(basis.record.armId === undefined ? {} : { armId: basis.record.armId }),
  });
  const members = new Map(basis.record.members.map((m) => [m.trial, m]));
  const trials: AssessedTrial[] = observations.map((o) => {
    const member = members.get(o.identity);
    const judged = member === undefined ? undefined : store.getVersion(member.evaluation);
    return {
      identity: o.identity,
      id: o.id,
      observation: structuredClone(o.record),
      outputs: o.record.outputs.map((output) => {
        const stored = store.getVersion(output.artifact)?.record as ArtifactRecord;
        const record = structuredClone(stored);
        return {
          role: output.role,
          artifact: output.artifact,
          record,
          bytes: async () => {
            const name = `${record.scope}/${record.name}`;
            try {
              const bytes = await readArtifact(record, { root });
              reads.push({ artifact: name, failed: false });
              return bytes;
            } catch (error) {
              reads.push({ artifact: name, failed: true });
              throw error;
            }
          },
        };
      }),
      ...(member === undefined || judged === undefined || judged.record.kind !== "evaluation"
        ? {}
        : {
            judged: {
              id: member.evaluation,
              evaluation: structuredClone(judged.record),
              basis: member.basis,
            },
          }),
    };
  });
  const declaration = adapter.capabilities.operations.assess;
  const request: AssessRequest = {
    project: session.project,
    assessedAt: session.importedAt(),
    label: "conformance-rescore",
    evaluator: fixtures.assess.evaluator,
    settings: fixtures.assess.settings ?? {},
    run: { id: run.id, record: structuredClone(run.record) },
    basis: { id: basis.id, record: structuredClone(basis.record) as AssessmentRecord },
    trials,
    ...(declaration?.canSpend === true ? { spend: {} } : {}),
  };
  return { request, store, root, reads };
}

async function runAssess(session: Session, request: AssessRequest): Promise<AssessOutput> {
  const assess = session.adapter.assess;
  if (assess === undefined) throw new Error("the adapter declares assess but has no assess method");
  return assess.call(session.adapter, request);
}

const ASSESS_CHECKS: Record<AssessCheckName, Check> = {
  async "assess returns records the store accepts"(session) {
    const problems: string[] = [];
    const setup = await assessSetup(session);
    const output = await runAssess(session, setup.request);
    const invalid = output.records.flatMap((record, index) => {
      const result = validateRecord(record);
      return result.ok
        ? []
        : [`record ${index}: ${result.issues[0]?.path || "(record)"}: ${result.issues[0]?.message}`];
    });
    if (invalid.length > 0) return invalid;
    // The attempt record Assay would add, in its simplest form, so the batch can be imported as it would be.
    const source: SourceRecord = {
      kind: "source",
      schemaVersion: 1,
      project: session.project,
      system: session.adapter.system,
      sourceId: "conformance-assess",
      contentDigest: digestJson(output.records.map((r) => recordId(r)).sort()),
      locator: "assess:conformance",
      attempt: {
        importedAt: session.importedAt(),
        adapter: { name: session.adapter.name, version: session.adapter.version },
      },
    };
    const link = recordId(source);
    try {
      setup.store.importRecords([
        source,
        ...output.records.map((r) => ({ ...r, source: link }) as AnyRecord),
      ]);
    } catch (error) {
      problems.push(`the store refused the records: ${messageOf(error)}`);
    }
    return problems;
  },

  async "assess is deterministic for equal input"(session) {
    const setup = await assessSetup(session);
    const ids = async (): Promise<string> => {
      const output = await runAssess(session, setup.request);
      return textOf({ records: output.records.map((r) => recordId(r)).sort(), usage: output.usage ?? null });
    };
    const first = await ids();
    const second = await ids();
    return first === second ? [] : ["assessing the same evidence twice yielded different records"];
  },

  async "assess never mutates the evidence it is given"(session) {
    const setup = await assessSetup(session);
    const before = snapshotOf(setup.request);
    await runAssess(session, setup.request);
    return snapshotOf(setup.request) === before ? [] : ["the request's records were changed by assess"];
  },

  async "assess refuses altered evidence"(session) {
    // On a copy of its own: the files are changed here, so they must never be the fixture's.
    const setup = await assessSetup(session, { isolated: true });
    const targets = setup.request.trials.flatMap((t) => t.outputs);
    if (targets.length === 0) return [];
    // Change the bytes after the request was built, as files edited after verification would be. Every
    // output is changed, so whichever one the adapter reads is one that no longer matches its digest.
    for (const path of new Set(targets.map((t) => join(setup.root, t.record.locator)))) {
      const original = await Bun.file(path).bytes();
      await Bun.write(path, new Uint8Array([...original, 33]));
    }
    const problems: string[] = [];
    try {
      await runAssess(session, setup.request);
      // Returning at all is acceptable only if the adapter never needed the altered bytes: a read that
      // failed and was then swallowed means it scored evidence it knew had changed. (An adapter that
      // returns having read nothing is not failed: whether a scorer must read the bytes is its own.)
      if (setup.reads.some((r) => r.failed)) {
        problems.push("a read of altered bytes failed and assess scored anyway instead of refusing");
      }
    } catch {
      // Refusing is the expected outcome.
    }
    return problems;
  },

  async "assess accounts for every trial it was handed"(session) {
    const setup = await assessSetup(session);
    const output = await runAssess(session, setup.request);
    const assessment = output.records.find((r): r is AssessmentRecord => r.kind === "assessment");
    if (assessment === undefined) return ["assess returned no assessment"];
    return assessCoverageProblems(setup.request, assessment);
  },

  async "assess emits a new assessment with its own evaluator identity"(session) {
    const setup = await assessSetup(session);
    const declaration = session.adapter.capabilities.operations.assess;
    if (declaration === undefined) return [];
    const output = await runAssess(session, setup.request);
    const parsed = parseAssessOutput(setup.request, declaration, output);
    return parsed.ok ? [] : [...parsed.problems];
  },

  async "assess honors the declared canSpend"(session) {
    const setup = await assessSetup(session);
    const declaration = session.adapter.capabilities.operations.assess;
    if (declaration === undefined) return [];
    const output = await runAssess(session, setup.request);
    const problems: string[] = [];
    const evaluators = output.records.flatMap((r) => (r.kind === "assessment" ? [r.evaluator] : []));
    if (!declaration.canSpend) {
      if (output.usage !== undefined)
        problems.push("the adapter declares it cannot spend but reported usage");
      if (evaluators.some((e) => e.kind === "ai"))
        problems.push("the adapter declares it cannot spend but its evaluator is ai");
    } else {
      if (output.usage === undefined)
        problems.push("the adapter declares it can spend but reported no usage");
      if (declaration.spendControl === undefined)
        problems.push("the adapter can spend and declares no spendControl");
    }
    return problems;
  },
};

const isAssessCheck = (name: CheckName): name is AssessCheckName =>
  (ASSESS_CHECK_NAMES as readonly string[]).includes(name);

const isRunCheck = (name: CheckName): name is RunCheckName =>
  (RUN_CHECK_NAMES as readonly string[]).includes(name);

// ---------------------------------------------------------------------------------------------
// The run checks. A check never makes a live request of the adapter: an adapter that got the gate
// wrong would spend. The live check judges the declaration through the same pure gate Assay uses.
// ---------------------------------------------------------------------------------------------

function runFixture(session: Session): NonNullable<ConformanceFixtures["run"]> {
  const fixture = session.fixtures.run;
  if (fixture === undefined) {
    throw new Error(
      "the adapter declares run, so the conformance fixtures must name a suite to run in mock mode (fixtures.run)",
    );
  }
  return fixture;
}

function mockRequest(session: Session): RunRequest {
  const fixture = runFixture(session);
  return {
    project: session.project,
    suite: fixture.suite,
    mode: "mock",
    output: session.directory(),
    options: fixture.options ?? {},
  };
}

const RUN_CHECKS: Record<RunCheckName, Check> = {
  async "run is declared consistently"(session) {
    const { adapter } = session;
    const problems: string[] = [];
    const declaration = adapter.capabilities.operations.run;
    if (declaration === undefined || typeof adapter.run !== "function") {
      return ["run must be declared and implemented together"];
    }
    try {
      defineAdapter(adapter);
    } catch (error) {
      problems.push(messageOf(error));
    }
    const modes = offeredRunModes(adapter);
    if (modes.length === 0) problems.push("the declaration offers no run mode");
    if (declaration.canSpend && declaration.spendControl === undefined) {
      problems.push("run can spend and declares no spendControl");
    }
    if (!declaration.canSpend && modes.includes("live")) {
      problems.push("run offers a live mode but declares that it cannot spend");
    }
    try {
      runFixture(session);
    } catch (error) {
      problems.push(messageOf(error));
    }
    return problems;
  },

  async "a mock run completes and its output imports as a direct import would"(session) {
    const { adapter } = session;
    if (!offeredRunModes(adapter).includes("mock")) return [];
    const declaration = adapter.capabilities.operations.run;
    if (declaration === undefined || adapter.run === undefined) return [];
    const problems: string[] = [];
    const request = mockRequest(session);
    const output = await adapter.run(request);
    const parsed = parseRunOutput(request, declaration, adapter.capabilities.capture, output);
    if (!parsed.ok) return [...parsed.problems];
    if (parsed.outcome !== "completed") {
      problems.push(
        `a mock run of the fixture suite ended ${parsed.outcome}${parsed.reason === undefined ? "" : ` (${parsed.reason})`}`,
      );
    }
    const store = session.store();
    for (const location of parsed.importable) {
      const read = await session.read(location);
      const sources = sourceOf(read.records);
      if (sources.length !== 1)
        problems.push(`${location} yielded ${sources.length} source records, not one`);
      for (const record of read.records) {
        const result = validateRecord(record);
        if (!result.ok)
          problems.push(`${location}: ${result.issues[0]?.path || "(record)"}: ${result.issues[0]?.message}`);
        if (record.kind === "observation") {
          const origins = new Set(record.calls.map((c) => c.origin));
          if (origins.size > 0 && (origins.size !== 1 || !origins.has("mock"))) {
            problems.push(`a mock request produced calls with origin ${[...origins].join(", ")}`);
          }
        }
      }
      if (problems.length > 0) return problems;
      const first = await importFromAdapter(store, adapter, { location, importedAt: session.importedAt() });
      if (first.stored === 0) problems.push(`importing ${location} stored nothing`);
      const before = canonicalJson(store.counts());
      const again = await importFromAdapter(store, adapter, { location, importedAt: session.importedAt() });
      if (again.stored !== 0 || again.conflicts !== 0) {
        problems.push(
          `importing the run's files a second time stored ${again.stored} and conflicted ${again.conflicts} records; a delegated run and a direct import of the same files must be one piece of evidence`,
        );
      }
      const copied = await importFromAdapter(store, adapter, {
        location: session.copy(location),
        importedAt: session.importedAt(),
      });
      if (copied.stored !== 0 || copied.conflicts !== 0) {
        problems.push(
          "importing a copy of the run's files stored or conflicted records; it must change nothing",
        );
      }
      if (canonicalJson(store.counts()) !== before)
        problems.push("importing the run's files again changed the store's counts");
    }
    return problems;
  },

  async "a live request is refused before the runner is called unless it is authorized, capped, and supported"(
    session,
  ) {
    const { adapter } = session;
    const declaration = adapter.capabilities.operations.run;
    if (declaration === undefined) return [];
    const problems: string[] = [];
    const decide = (spend?: { authorized: boolean; capUsd?: number }) =>
      runDispatchDecision({ declaration, mode: "live", permission: { allowed: true }, spend });
    if (!offeredRunModes(adapter).includes("live")) {
      if (declaration.canSpend) {
        problems.push("run can spend but offers no live mode (its origins do not include live)");
      }
      return problems;
    }
    const unauthorized = decide();
    if (unauthorized.allowed) {
      problems.push("a live request with no authorization and no cap passed the gate");
    } else {
      const checks = unauthorized.refusals.map((r) => r.check);
      for (const wanted of ["spend_authorization", "spend_cap"] as const) {
        if (!checks.includes(wanted))
          problems.push(`a live request with no authorization and no cap was not refused for ${wanted}`);
      }
    }
    if (decide({ authorized: false, capUsd: 1 }).allowed)
      problems.push("a cap alone authorized a live request");
    if (decide({ authorized: true }).allowed) problems.push("a live request with no cap passed the gate");
    const supported = declaration.spendControl === "supported";
    if (decide({ authorized: true, capUsd: 1 }).allowed !== supported) {
      problems.push(
        supported
          ? "an authorized, capped live request was refused although the adapter supports the project's spend control"
          : "an authorized, capped live request passed although the adapter does not support the project's spend control",
      );
    }
    return problems;
  },

  async "a replay request with nothing to replay from is refused"(session) {
    const { adapter } = session;
    if (!offeredRunModes(adapter).includes("replay") || adapter.run === undefined) return [];
    const fixture = runFixture(session);
    const request: RunRequest = {
      project: session.project,
      suite: fixture.suite,
      mode: "replay",
      output: session.directory(),
      options: fixture.options ?? {},
    };
    try {
      await adapter.run(request);
    } catch (error) {
      return isRunRefused(error) ? [] : [`refused, but not with a RunRefusedError: ${messageOf(error)}`];
    }
    return ["a replay request with no replayFrom was run instead of refused"];
  },
};

const CHECKS: Record<ImportCheckName, Check> = {
  async "declares a compatible contract and capabilities"({ adapter }) {
    try {
      defineAdapter(adapter);
      return [];
    } catch (error) {
      return [messageOf(error)];
    }
  },

  async "emits valid records"(session) {
    const problems: string[] = [];
    const source = await session.source();
    const output = await session.read(source.location);
    const { records } = output;
    if (!session.adapter.sourceVersions.includes(output.sourceVersion)) {
      problems.push(
        `reported source version ${JSON.stringify(output.sourceVersion)}, which is not in its sourceVersions`,
      );
    }
    if (records.length === 0) problems.push("yielded no records for a valid source");
    records.forEach((record, index) => {
      const result = validateRecord(record);
      if (!result.ok) {
        for (const issue of result.issues.slice(0, 3)) {
          problems.push(
            `record ${index} (${String((record as { kind?: unknown }).kind)}): ${issue.path || "(record)"}: ${issue.message}`,
          );
        }
        return;
      }
      if (record.project !== session.project) {
        problems.push(
          `record ${index} (${record.kind}) belongs to project ${JSON.stringify(record.project)}, not the requested ${JSON.stringify(session.project)}`,
        );
      }
    });
    const sources = sourceOf(records);
    if (sources.length !== 1) {
      problems.push(`expected exactly one source record, found ${sources.length}`);
    } else if (sources[0] !== undefined) {
      const link = recordId(sources[0]);
      records.forEach((record, index) => {
        if (record.kind !== "source" && record.source !== link) {
          problems.push(`record ${index} (${record.kind}) does not link the import's source record`);
        }
      });
    }
    if (problems.length > 0) return problems;
    try {
      session.store().importRecords(records);
    } catch (error) {
      problems.push(`the store refused the records: ${messageOf(error)}`);
    }
    return problems;
  },

  async "preserves source identities"(session) {
    const problems: string[] = [];
    const source = await session.source();
    const { records } = await session.read(source.location);
    const runs = new Set(records.flatMap((r) => (r.kind === "run" ? [canonicalJson(r.key)] : [])));
    for (const key of source.runs) {
      if (!runs.has(canonicalJson(key)))
        problems.push(`run ${canonicalJson(key)} is missing from the records`);
    }
    if (runs.size !== source.runs.length)
      problems.push(`yielded ${runs.size} runs; the source holds ${source.runs.length}`);
    const found = new Set(records.flatMap((r) => (r.kind === "observation" ? [canonicalJson(r.key)] : [])));
    const expected = new Set(source.observations.map((key) => canonicalJson(key)));
    for (const key of expected)
      if (!found.has(key)) problems.push(`observation ${key} is missing from the records`);
    for (const key of found) if (!expected.has(key)) problems.push(`observation ${key} is not in the source`);
    return problems;
  },

  async "keeps its records within its declaration"(session) {
    const problems: string[] = [];
    const { adapter } = session;
    const source = await session.source();
    const { records } = await session.read(source.location);
    const declared = new Map(adapter.metrics.map((m) => [m.name, m]));
    const covers = adapter.capabilities.scenarioDigestCovers;
    for (const record of records) {
      if (record.kind === "source") {
        if (record.system !== adapter.system)
          problems.push(
            `source.system is ${JSON.stringify(record.system)}; the adapter declares ${JSON.stringify(adapter.system)}`,
          );
        const { name, version } = record.attempt.adapter;
        if (name !== adapter.name || version !== adapter.version) {
          problems.push(
            `the import attempt names adapter ${name}@${version}; the adapter is ${adapter.name}@${adapter.version}`,
          );
        }
      }
      if (record.kind === "observation") {
        for (const call of record.calls) {
          if (!adapter.capabilities.origins.includes(call.origin)) {
            problems.push(`a call has origin ${call.origin}, which the adapter does not declare`);
          }
        }
      }
      if (record.kind === "run" && record.scenarioDigestCovers.state === "known") {
        if (covers.state !== "known") {
          problems.push(
            "a run claims to know what scenario digests cover, but the adapter declares it cannot say",
          );
        } else if (
          canonicalJson([...record.scenarioDigestCovers.value].sort()) !==
          canonicalJson([...covers.value].sort())
        ) {
          problems.push("a run states what scenario digests cover, other than what the adapter declares");
        }
      }
      if (record.kind === "evaluation" || record.kind === "assessment") {
        for (const metric of record.metrics) {
          const meaning = declared.get(metric.name);
          if (meaning === undefined) {
            problems.push(
              `metric ${JSON.stringify(metric.name)} is emitted but not declared in the adapter's metrics`,
            );
          } else if (
            canonicalJson(meaning.unit) !== canonicalJson(metric.unit) ||
            meaning.direction !== metric.direction ||
            meaning.aggregation !== metric.aggregation
          ) {
            problems.push(
              `metric ${JSON.stringify(metric.name)} is emitted with a unit, direction, or aggregation other than the declared one`,
            );
          }
        }
      }
    }
    return [...new Set(problems)];
  },

  async "refuses unknown source versions"(session) {
    const location = await session.fixtures.unsupportedVersion(session.directory());
    try {
      const output = await session.read(location);
      return [
        `read a source of an unsupported version and yielded ${output.records.length} records instead of refusing`,
      ];
    } catch (error) {
      return isUnsupportedSourceVersion(error)
        ? []
        : [`refused, but not with an UnsupportedSourceVersionError: ${messageOf(error)}`];
    }
  },

  async "reimport is a no-op"(session) {
    const problems: string[] = [];
    const source = await session.source();
    const store = session.store();
    const first = await importFromAdapter(store, session.adapter, {
      location: source.location,
      importedAt: session.importedAt(),
    });
    if (first.stored === 0) problems.push("the first import stored nothing");
    const before = canonicalJson(store.counts());
    const again = await importFromAdapter(store, session.adapter, {
      location: source.location,
      importedAt: session.importedAt(),
    });
    if (again.stored !== 0 || again.conflicts !== 0) {
      problems.push(
        `importing the same source again stored ${again.stored} and conflicted ${again.conflicts} records; it must change nothing`,
      );
    }
    if (canonicalJson(store.counts()) !== before)
      problems.push("importing the same source again changed the store's counts");
    return problems;
  },

  async "reads the same source from two locations as one execution"(session) {
    const problems: string[] = [];
    const source = await session.source();
    const copy = session.copy(source.location);
    const store = session.store();
    await importFromAdapter(store, session.adapter, {
      location: source.location,
      importedAt: session.importedAt(),
    });
    const before = canonicalJson(store.counts());
    const report = await importFromAdapter(store, session.adapter, {
      location: copy,
      importedAt: session.importedAt(),
    });
    if (report.stored !== 0 || report.conflicts !== 0) {
      problems.push(
        `the copy stored ${report.stored} and conflicted ${report.conflicts} records; the same source at another location must change nothing`,
      );
    }
    if (canonicalJson(store.counts()) !== before)
      problems.push("importing the copy changed the store's counts");
    if (store.listRuns().length !== source.runs.length) {
      problems.push(
        `the store holds ${store.listRuns().length} runs after importing two locations; the source holds ${source.runs.length}`,
      );
    }
    return problems;
  },

  async "emits the same records every time"(session) {
    const source = await session.source();
    const ids = async (location: string): Promise<string> =>
      canonicalJson((await session.read(location)).records.map((r) => recordId(r)).sort());
    const first = await ids(source.location);
    const second = await ids(source.location);
    const copied = await ids(session.copy(source.location));
    const problems: string[] = [];
    if (first !== second) problems.push("reading the same source twice yielded different records");
    if (first !== copied) problems.push("reading a copy of the source yielded different records");
    return problems;
  },

  async "keeps an altered copy as a conflict"(session) {
    const { alter } = session.fixtures;
    if (alter === undefined) return [];
    const problems: string[] = [];
    const source = await session.source();
    const altered = session.copy(source.location);
    await alter(altered);
    const store = session.store();
    await importFromAdapter(store, session.adapter, {
      location: source.location,
      importedAt: session.importedAt(),
    });
    const before = store.counts();
    const report = await importFromAdapter(store, session.adapter, {
      location: altered,
      importedAt: session.importedAt(),
    });
    const after = store.counts();
    if (report.conflicts === 0) problems.push("a copy whose content changed was not reported as a conflict");
    for (const kind of ["run", "observation"] as const) {
      if (after[kind].identities !== before[kind].identities) {
        problems.push(
          `the altered copy added ${kind} identities; it must be another version of the same ones`,
        );
      }
    }
    if (after.source.versions <= before.source.versions)
      problems.push("the altered copy's source was not kept beside the original");
    return problems;
  },
};

/**
 * Runs the conformance checks against an adapter and returns one result per check. A check that
 * throws fails with the error as its problem. Temp directories and stores are removed afterwards.
 * `registerConformance` (from `@assay/testing/conformance`) wraps this for `bun:test`.
 */
export async function checkAdapter(
  adapter: Adapter,
  fixtures: ConformanceFixtures,
  options: CheckOptions = {},
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const name of checkNamesFor(adapter)) {
    if (options.only !== undefined && !options.only.includes(name)) continue;
    if (name === "keeps an altered copy as a conflict" && fixtures.alter === undefined) {
      results.push({ name, ok: true, problems: [], skipped: true });
      continue;
    }
    const session = new Session(adapter, fixtures, options.project ?? "conformance");
    try {
      const check = isAssessCheck(name)
        ? ASSESS_CHECKS[name]
        : isRunCheck(name)
          ? RUN_CHECKS[name]
          : CHECKS[name as ImportCheckName];
      const problems = await check(session);
      results.push({ name, ok: problems.length === 0, problems, skipped: false });
    } catch (error) {
      results.push({ name, ok: false, problems: [`threw: ${messageOf(error)}`], skipped: false });
    } finally {
      session.cleanup();
    }
  }
  return results;
}
