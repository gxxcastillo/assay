import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { defineAdapter, isUnsupportedSourceVersion } from "@assay/adapter-contract";
import type { Adapter, ImportOutput } from "@assay/adapter-contract";
import { canonicalJson, recordId, validateRecord } from "@assay/records";
import type { AnyRecord, ObservationKey, RunKey, SourceRecord } from "@assay/records";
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
export type CheckName = (typeof CHECK_NAMES)[number];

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

const CHECKS: Record<CheckName, Check> = {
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
  for (const name of CHECK_NAMES) {
    if (options.only !== undefined && !options.only.includes(name)) continue;
    if (name === "keeps an altered copy as a conflict" && fixtures.alter === undefined) {
      results.push({ name, ok: true, problems: [], skipped: true });
      continue;
    }
    const session = new Session(adapter, fixtures, options.project ?? "conformance");
    try {
      const problems = await CHECKS[name](session);
      results.push({ name, ok: problems.length === 0, problems, skipped: false });
    } catch (error) {
      results.push({ name, ok: false, problems: [`threw: ${messageOf(error)}`], skipped: false });
    } finally {
      session.cleanup();
    }
  }
  return results;
}
