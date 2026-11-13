import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import type {
  AnyRecord,
  AssessmentRecord,
  EvaluationRecord,
  ObservationRecord,
  RecordId,
  RecordKind,
  Reference,
  RunKey,
  RunRecord,
  SourceRecord,
} from "@assay/records";
import {
  RECORD_KINDS,
  canonicalJson,
  identityKey,
  recordId,
  recordReferences,
  runIdentityKey,
  validateRecord,
} from "@assay/records";
import type { AccessOperation, ImportIssue } from "./errors";
import {
  ImportRejectedError,
  ProjectRestrictedError,
  RunFinalizedError,
  StoreBusyError,
  StoreProjectMismatchError,
  UnknownVersionError,
} from "./errors";
import { assertProjectName, preparePrivateFile, resolveStorePath } from "./location";
import { inspectExistingDatabase, prepareDatabase } from "./schema";
import type {
  AccessDecision,
  ActiveRunState,
  AssessmentQuery,
  EvaluationQuery,
  ImportOutcome,
  ImportReport,
  KindCounts,
  ListOptions,
  ObservationQuery,
  Related,
  Relations,
  Restriction,
  RunRef,
  RunStatus,
  RunSummary,
  Selection,
  Sighting,
  Store,
  StoreOptions,
  StoredEntry,
  Versioned,
} from "./types";

/** Records are written in this order so that a record's targets are usually in place before it. */
const WRITE_ORDER: readonly RecordKind[] = [
  "source",
  "run",
  "artifact",
  "observation",
  "evaluation",
  "assessment",
];

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

interface RecordRow {
  readonly id: string;
  readonly identity: string;
  readonly body: string;
  readonly stored_at: string;
}

const RECORD_SELECT = `SELECT r.id, r.identity, r.body, i.imported_at AS stored_at
  FROM records r JOIN imports i ON i.id = r.import_id`;

interface Prepared {
  readonly index: number;
  readonly record: AnyRecord;
  readonly id: RecordId;
  readonly identity: string;
  readonly body: string;
  readonly runIdentity: string | null;
  readonly armId: string | null;
  readonly trial: string | null;
  readonly refs: readonly Reference[];
  readonly locator: string;
  readonly sourceId: string;
  readonly attempt: string | null;
}

function storePathOf(options: StoreOptions): string {
  return resolve(
    options.path ??
      resolveStorePath(
        options.env === undefined
          ? { project: options.project }
          : { project: options.project, env: options.env },
      ),
  );
}

function busyTimeoutOf(options: StoreOptions): number {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError("busyTimeoutMs must be a non-negative integer");
  }
  return busyTimeoutMs;
}

export function openStore(options: StoreOptions): Store {
  assertProjectName(options.project);
  const path = storePathOf(options);
  const busyTimeoutMs = busyTimeoutOf(options);
  preparePrivateFile(path);
  const db = new Database(path);
  try {
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const stored = prepareDatabase(db, path, options.project, busyTimeoutMs);
    if (stored !== options.project) throw new StoreProjectMismatchError(path, stored, options.project);
    db.run("PRAGMA foreign_keys = ON");
  } catch (error) {
    db.close();
    throw isBusy(error) ? new StoreBusyError(path, busyTimeoutMs, { cause: error }) : error;
  }
  return new SqliteStore(db, path, options.project, busyTimeoutMs, options.clock ?? (() => new Date()));
}

/**
 * Opens a store only if one already exists, and never initializes anything: no directories, no file,
 * no schema, no journal-mode change. Returns `undefined` when there is no file at the path. A file
 * that is blank or is not an Assay store, an unsupported version, and a store of another project are
 * refused with the same errors `openStore` gives, leaving the file as it was.
 */
export function openExistingStore(options: StoreOptions): Store | undefined {
  assertProjectName(options.project);
  const path = storePathOf(options);
  const busyTimeoutMs = busyTimeoutOf(options);
  if (!existsSync(path)) return undefined;
  const db = new Database(path, { readwrite: true });
  try {
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const stored = inspectExistingDatabase(db, path);
    if (stored !== options.project) throw new StoreProjectMismatchError(path, stored, options.project);
    db.run("PRAGMA synchronous = FULL");
    db.run("PRAGMA foreign_keys = ON");
  } catch (error) {
    db.close();
    throw isBusy(error) ? new StoreBusyError(path, busyTimeoutMs, { cause: error }) : error;
  }
  return new SqliteStore(db, path, options.project, busyTimeoutMs, options.clock ?? (() => new Date()));
}

function isBusy(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown };
  return (
    (typeof e.code === "string" && e.code.startsWith("SQLITE_BUSY")) ||
    (typeof e.message === "string" && /database is locked/i.test(e.message))
  );
}

class SqliteStore implements Store {
  constructor(
    private readonly db: Database,
    readonly path: string,
    readonly project: string,
    private readonly busyTimeoutMs: number,
    private readonly now: () => Date,
  ) {}

  // -- plumbing ------------------------------------------------------------------------------

  private all<T>(sql: string, ...params: SQLQueryBindings[]): T[] {
    return this.db.query(sql).all(...params) as T[];
  }

  private one<T>(sql: string, ...params: SQLQueryBindings[]): T | undefined {
    return (this.db.query(sql).get(...params) as T | null) ?? undefined;
  }

  private run(sql: string, ...params: SQLQueryBindings[]): { changes: number; lastInsertRowid: number } {
    const result = this.db.query(sql).run(...params);
    return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
  }

  /** Runs `work` in one write transaction. Writers queue on the database lock, up to the timeout. */
  private write<T>(work: () => T): T {
    try {
      return this.db.transaction(work).immediate();
    } catch (error) {
      throw isBusy(error) ? new StoreBusyError(this.path, this.busyTimeoutMs, { cause: error }) : error;
    }
  }

  /** Runs a read against one consistent snapshot, after the access check every read must pass. */
  private read<T>(work: () => T): T {
    return this.db
      .transaction(() => {
        this.requireAccess("inspect");
        return work();
      })
      .deferred();
  }

  private runIdentity(ref: RunRef): string {
    return runIdentityKey(this.project, ref.suite, ref.key);
  }

  // -- import ---------------------------------------------------------------------------------

  importRecords(input: readonly unknown[]): ImportReport {
    const prepared = this.prepare(input);
    return this.write(() => this.apply(prepared));
  }

  private prepare(input: readonly unknown[]): Prepared[] {
    const issues: ImportIssue[] = [];
    const prepared: Prepared[] = [];
    input.forEach((raw, index) => {
      const result = validateRecord(raw);
      if (!result.ok) {
        const shown = result.issues
          .slice(0, 3)
          .map((issue) => `${issue.path === "" ? "(record)" : issue.path}: ${issue.message}`)
          .join("; ");
        issues.push({
          index,
          code: "invalid_record",
          message: `not a valid record (${shown})`,
          issues: result.issues,
        });
        return;
      }
      const record = result.record;
      if (record.project !== this.project) {
        issues.push({
          index,
          code: "wrong_project",
          message: `a ${record.kind} record of project ${JSON.stringify(record.project)} cannot be stored in the store of project ${JSON.stringify(this.project)}`,
        });
        return;
      }
      prepared.push(describe(index, record));
    });
    if (issues.length > 0) throw new ImportRejectedError(issues);
    return prepared;
  }

  private apply(prepared: readonly Prepared[]): ImportReport {
    const importId = this.run(
      "INSERT INTO imports (imported_at) VALUES (?)",
      this.now().toISOString(),
    ).lastInsertRowid;
    let changed = false;
    const outcomes: ImportOutcome[] = new Array(prepared.length);
    const added: Prepared[] = [];
    const ordered = [...prepared].sort(
      (a, b) => WRITE_ORDER.indexOf(a.record.kind) - WRITE_ORDER.indexOf(b.record.kind),
    );

    for (const p of ordered) {
      const base = { id: p.id, kind: p.record.kind, identity: p.identity };
      if (this.one("SELECT 1 AS present FROM records WHERE id = ?", p.id) !== undefined) {
        outcomes[p.index] = { ...base, result: "unchanged" };
      } else {
        const earlier = this.all<{ id: RecordId }>(
          "SELECT id FROM records WHERE identity = ? ORDER BY seq",
          p.identity,
        ).map((row) => row.id);
        this.run(
          "INSERT INTO records (id, kind, identity, run_identity, arm_id, trial, body, import_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          p.id,
          p.record.kind,
          p.identity,
          p.runIdentity,
          p.armId,
          p.trial,
          p.body,
          importId,
        );
        outcomes[p.index] =
          earlier.length === 0
            ? { ...base, result: "stored" }
            : { ...base, result: "conflict", conflictsWith: earlier };
        added.push(p);
        changed = true;
      }
      const sighting = this.run(
        "INSERT OR IGNORE INTO sightings (record_id, locator, source_id, attempt, import_id) VALUES (?, ?, ?, ?, ?)",
        p.id,
        p.locator,
        p.sourceId,
        p.attempt,
        importId,
      );
      if (sighting.changes > 0) changed = true;
    }

    const issues: ImportIssue[] = [];
    for (const p of added) this.link(p, issues);
    if (issues.length > 0) throw new ImportRejectedError(issues);

    // A stored run record is immutable evidence; its in-progress status is no longer needed.
    for (const p of prepared) {
      if (p.record.kind === "run") this.run("DELETE FROM active_runs WHERE run_identity = ?", p.identity);
    }
    if (!changed) this.run("DELETE FROM imports WHERE id = ?", importId);

    const count = (result: ImportOutcome["result"]): number =>
      outcomes.filter((o) => o.result === result).length;
    return {
      outcomes,
      stored: count("stored"),
      unchanged: count("unchanged"),
      conflicts: count("conflict"),
      importId: changed ? importId : undefined,
    };
  }

  /** Records a new version's references and checks that each resolves to a stored version. */
  private link(p: Prepared, issues: ImportIssue[]): void {
    const where = { index: p.index };
    const lookup = (id: RecordId) =>
      this.one<{
        identity: string;
        run_identity: string | null;
        arm_id: string | null;
        trial: string | null;
      }>("SELECT identity, run_identity, arm_id, trial FROM records WHERE id = ?", id);
    for (const ref of p.refs) {
      if (lookup(ref.id) === undefined) {
        issues.push({
          ...where,
          code: "missing_reference",
          message: `${p.record.kind} refers to ${ref.id} (${ref.relation}), which is neither stored nor in this batch`,
        });
        continue;
      }
      this.run(
        "INSERT OR IGNORE INTO links (from_id, relation, to_id) VALUES (?, ?, ?)",
        p.id,
        ref.relation,
        ref.id,
      );
    }

    const suiteOf = (id: RecordId): string | undefined => {
      const row = this.one<{ body: string }>("SELECT body FROM records WHERE id = ?", id);
      return row === undefined ? undefined : (JSON.parse(row.body) as { suite: string }).suite;
    };
    const record = p.record;
    if (record.kind === "evaluation") {
      const target = lookup(record.observation);
      if (target === undefined) return;
      const observationSuite = suiteOf(record.observation);
      if (observationSuite !== record.suite) {
        issues.push({
          ...where,
          code: "inconsistent_reference",
          message: `evaluation is in suite ${JSON.stringify(record.suite)} but the observation it judges is in suite ${JSON.stringify(observationSuite)}`,
        });
        return;
      }
      if (target.identity !== record.trial) {
        issues.push({
          ...where,
          code: "inconsistent_reference",
          message: `evaluation says it judges trial ${record.trial} but names an observation version of ${target.identity}`,
        });
        return;
      }
      this.run(
        "UPDATE records SET run_identity = ?, arm_id = ? WHERE id = ?",
        target.run_identity,
        target.arm_id,
        p.id,
      );
    } else if (record.kind === "assessment") {
      const run = this.one<{ id: RecordId }>(
        "SELECT id FROM records WHERE kind = 'run' AND identity = ? ORDER BY seq LIMIT 1",
        p.runIdentity,
      );
      const runSuite = run === undefined ? undefined : suiteOf(run.id);
      if (runSuite !== undefined && runSuite !== record.suite) {
        issues.push({
          ...where,
          code: "inconsistent_reference",
          message: `assessment is in suite ${JSON.stringify(record.suite)} but the run it assesses is in suite ${JSON.stringify(runSuite)}`,
        });
      }
      for (const member of record.members) {
        const target = lookup(member.evaluation);
        if (target === undefined) continue;
        const memberSuite = suiteOf(member.evaluation);
        const mismatch =
          target.trial !== member.trial
            ? `is an evaluation of ${target.trial}, not of trial ${member.trial}`
            : memberSuite !== record.suite
              ? `is in suite ${JSON.stringify(memberSuite)}, not ${JSON.stringify(record.suite)}`
              : target.run_identity !== p.runIdentity
                ? "belongs to a different run"
                : record.armId !== undefined && target.arm_id !== record.armId
                  ? `belongs to arm ${JSON.stringify(target.arm_id)}, not ${JSON.stringify(record.armId)}`
                  : undefined;
        if (mismatch !== undefined) {
          issues.push({
            ...where,
            code: "inconsistent_reference",
            message: `assessment member ${member.evaluation} ${mismatch}`,
          });
        }
      }
    }
  }

  // -- run lifecycle --------------------------------------------------------------------------

  setRunStatus(ref: RunRef, state: ActiveRunState): void {
    if (state.state !== "queued" && state.state !== "running") {
      throw new RangeError(`run state must be "queued" or "running", not ${JSON.stringify(state.state)}`);
    }
    for (const [name, value] of [
      ["completed", state.completed],
      ["total", state.total],
    ] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new RangeError(`${name} must be a non-negative integer`);
      }
    }
    if (state.completed !== undefined && state.total !== undefined && state.completed > state.total) {
      throw new RangeError("completed cannot exceed total");
    }
    const identity = this.runIdentity(ref);
    this.write(() => {
      const existing = this.one<{ id: RecordId<"run"> }>(
        "SELECT id FROM records WHERE identity = ? ORDER BY seq LIMIT 1",
        identity,
      );
      if (existing !== undefined) throw new RunFinalizedError(existing.id);
      this.run(
        `INSERT INTO active_runs (run_identity, suite, run_key, state, completed, total, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (run_identity) DO UPDATE SET
           state = excluded.state, completed = excluded.completed, total = excluded.total, updated_at = excluded.updated_at`,
        identity,
        ref.suite,
        canonicalJson(ref.key),
        state.state,
        state.completed ?? null,
        state.total ?? null,
        this.now().toISOString(),
      );
    });
  }

  // -- reads ----------------------------------------------------------------------------------

  private versioned<R extends AnyRecord>(rows: readonly RecordRow[], select?: Selection): Versioned<R>[] {
    const groups = new Map<string, RecordRow[]>();
    for (const row of rows) {
      const group = groups.get(row.identity);
      if (group === undefined) groups.set(row.identity, [row]);
      else group.push(row);
    }
    return [...groups].map(([identity, group]) => pick<R>(identity, group, select?.[identity]));
  }

  private rowsOf(kind: RecordKind, filters: Record<string, string | undefined> = {}): RecordRow[] {
    const clauses = ["r.kind = ?"];
    const params: SQLQueryBindings[] = [kind];
    for (const [column, value] of Object.entries(filters)) {
      if (value === undefined) continue;
      clauses.push(`r.${column} = ?`);
      params.push(value);
    }
    return this.all<RecordRow>(`${RECORD_SELECT} WHERE ${clauses.join(" AND ")} ORDER BY r.seq`, ...params);
  }

  listSources(options: ListOptions = {}): Versioned<SourceRecord>[] {
    return this.read(() => {
      return this.versioned<SourceRecord>(this.rowsOf("source"), options.select);
    });
  }

  listRuns(options: ListOptions = {}): RunSummary[] {
    return this.read(() => {
      const stored = this.versioned<RunRecord>(this.rowsOf("run"), options.select).map(summaryOf);
      const knownIdentities = new Set(stored.map((s) => s.identity));
      const active = this.all<ActiveRow>("SELECT * FROM active_runs ORDER BY rowid")
        .filter((row) => !knownIdentities.has(row.run_identity))
        .map((row) => this.activeSummary(row));
      return [...stored, ...active];
    });
  }

  listObservations(query: ObservationQuery, options: ListOptions = {}): Versioned<ObservationRecord>[] {
    return this.read(() => {
      return this.versioned<ObservationRecord>(
        this.rowsOf("observation", { run_identity: this.runIdentity(query.run), arm_id: query.armId }),
        options.select,
      );
    });
  }

  listEvaluations(query: EvaluationQuery = {}, options: ListOptions = {}): Versioned<EvaluationRecord>[] {
    return this.read(() => {
      return this.versioned<EvaluationRecord>(
        this.rowsOf("evaluation", {
          trial: query.trial,
          run_identity: query.run === undefined ? undefined : this.runIdentity(query.run),
          arm_id: query.armId,
        }),
        options.select,
      );
    });
  }

  listAssessments(query: AssessmentQuery = {}, options: ListOptions = {}): Versioned<AssessmentRecord>[] {
    return this.read(() => {
      return this.versioned<AssessmentRecord>(
        this.rowsOf("assessment", {
          run_identity: query.run === undefined ? undefined : this.runIdentity(query.run),
          arm_id: query.armId,
        }),
        options.select,
      );
    });
  }

  get(identity: string, options: { readonly version?: RecordId } = {}): StoredEntry | undefined {
    return this.read(() => {
      const group = this.all<RecordRow>(`${RECORD_SELECT} WHERE r.identity = ? ORDER BY r.seq`, identity);
      if (group.length === 0) return undefined;
      return this.withSightings(pick<AnyRecord>(identity, group, options.version));
    });
  }

  getVersion(id: RecordId): StoredEntry | undefined {
    return this.read(() => {
      const row = this.one<{ identity: string }>("SELECT identity FROM records WHERE id = ?", id);
      if (row === undefined) return undefined;
      return this.get(row.identity, { version: id });
    });
  }

  getRun(ref: RunRef, options: ListOptions = {}): RunSummary | undefined {
    return this.read(() => {
      const identity = this.runIdentity(ref);
      const group = this.all<RecordRow>(`${RECORD_SELECT} WHERE r.identity = ? ORDER BY r.seq`, identity);
      if (group.length > 0) return summaryOf(pick<RunRecord>(identity, group, options.select?.[identity]));
      const active = this.one<ActiveRow>("SELECT * FROM active_runs WHERE run_identity = ?", identity);
      return active === undefined ? undefined : this.activeSummary(active);
    });
  }

  runStatus(ref: RunRef): RunStatus | undefined {
    return this.getRun(ref)?.status;
  }

  private activeSummary(row: ActiveRow): RunSummary {
    const key = JSON.parse(row.run_key) as RunKey;
    const status: RunStatus = {
      phase: "active",
      updatedAt: row.updated_at,
      state: row.state,
      ...(row.completed === null ? {} : { completed: row.completed }),
      ...(row.total === null ? {} : { total: row.total }),
    };
    return { ref: { suite: row.suite, key }, identity: row.run_identity, status };
  }

  private withSightings(entry: Versioned): StoredEntry {
    const rows = this.all<{
      locator: string;
      source_id: string;
      attempt: string | null;
      import_id: number;
      imported_at: string;
    }>(
      `SELECT s.locator, s.source_id, s.attempt, s.import_id, i.imported_at
       FROM sightings s JOIN imports i ON i.id = s.import_id
       WHERE s.record_id = ? ORDER BY s.rowid`,
      entry.id,
    );
    const sightings: Sighting[] = rows.map((row) => ({
      importId: row.import_id,
      importedAt: row.imported_at,
      ...(row.locator === "" ? {} : { locator: row.locator }),
      ...(row.source_id === "" ? {} : { source: row.source_id as RecordId<"source"> }),
      ...(row.attempt === null ? {} : { attempt: JSON.parse(row.attempt) as SourceRecord["attempt"] }),
    }));
    // Where the version has been read from: its own locators, or, for a kind that has none (a run,
    // an observation), those of the sources it came with.
    const locations = new Set<string>();
    for (const row of rows) {
      if (row.locator !== "") {
        locations.add(row.locator);
      } else if (row.source_id !== "") {
        const viaSource = this.all<{ locator: string }>(
          "SELECT locator FROM sightings WHERE record_id = ? AND locator <> '' ORDER BY rowid",
          row.source_id,
        );
        for (const found of viaSource) locations.add(found.locator);
      }
    }
    return { ...entry, sightings, locations: [...locations] };
  }

  relations(id: RecordId): Relations {
    return this.read(() => {
      const out = (rows: { relation: string; other: string }[]): Related[] =>
        rows.map((row) => ({ relation: row.relation as Related["relation"], id: row.other as RecordId }));
      return {
        references: out(
          this.all("SELECT relation, to_id AS other FROM links WHERE from_id = ? ORDER BY rowid", id),
        ),
        referencedBy: out(
          this.all("SELECT relation, from_id AS other FROM links WHERE to_id = ? ORDER BY rowid", id),
        ),
      };
    });
  }

  runOf(id: RecordId, options: ListOptions = {}): Versioned<RunRecord> | undefined {
    return this.read(() => {
      const row = this.one<{ run_identity: string | null }>(
        "SELECT run_identity FROM records WHERE id = ?",
        id,
      );
      if (row?.run_identity == null) return undefined;
      const group = this.all<RecordRow>(
        `${RECORD_SELECT} WHERE r.identity = ? ORDER BY r.seq`,
        row.run_identity,
      );
      return group.length === 0
        ? undefined
        : pick<RunRecord>(row.run_identity, group, options.select?.[row.run_identity]);
    });
  }

  counts(): Record<RecordKind, KindCounts> {
    return this.read(() => {
      const totals = this.all<{ kind: RecordKind; versions: number; identities: number }>(
        "SELECT kind, count(*) AS versions, count(DISTINCT identity) AS identities FROM records GROUP BY kind",
      );
      const conflicted = this.all<{ kind: RecordKind; n: number }>(
        "SELECT kind, count(*) AS n FROM (SELECT kind FROM records GROUP BY identity HAVING count(*) > 1) GROUP BY kind",
      );
      const result = {} as Record<RecordKind, KindCounts>;
      for (const kind of RECORD_KINDS) {
        const total = totals.find((t) => t.kind === kind);
        result[kind] = {
          identities: total?.identities ?? 0,
          versions: total?.versions ?? 0,
          conflicts: conflicted.find((c) => c.kind === kind)?.n ?? 0,
        };
      }
      return result;
    });
  }

  // -- access restriction ---------------------------------------------------------------------

  restriction(): Restriction | undefined {
    return this.one<Restriction>(
      "SELECT project, reason, since FROM restriction WHERE project = ?",
      this.project,
    );
  }

  restrict(reason: string): void {
    if (reason.trim() === "") throw new RangeError("a restriction must state its reason");
    this.write(() => {
      this.run(
        `INSERT INTO restriction (project, reason, since) VALUES (?, ?, ?)
         ON CONFLICT (project) DO UPDATE SET reason = excluded.reason, since = excluded.since`,
        this.project,
        reason.trim(),
        this.now().toISOString(),
      );
    });
  }

  lift(): void {
    this.write(() => {
      this.run("DELETE FROM restriction WHERE project = ?", this.project);
    });
  }

  checkAccess(operation: AccessOperation): AccessDecision {
    const restriction = this.restriction();
    return restriction === undefined
      ? { allowed: true }
      : { allowed: false, project: this.project, operation, reason: restriction.reason };
  }

  requireAccess(operation: AccessOperation): void {
    const decision = this.checkAccess(operation);
    if (!decision.allowed)
      throw new ProjectRestrictedError(decision.project, decision.operation, decision.reason);
  }

  close(): void {
    this.db.close();
  }
}

interface ActiveRow {
  readonly run_identity: string;
  readonly suite: string;
  readonly run_key: string;
  readonly state: "queued" | "running";
  readonly completed: number | null;
  readonly total: number | null;
  readonly updated_at: string;
}

function pick<R extends AnyRecord>(
  identity: string,
  group: readonly RecordRow[],
  wanted?: RecordId,
): Versioned<R> {
  const first = group[0];
  if (first === undefined) throw new UnknownVersionError(identity, wanted ?? "(any)");
  const chosen = wanted === undefined ? first : group.find((row) => row.id === wanted);
  if (chosen === undefined) throw new UnknownVersionError(identity, wanted ?? "(any)");
  return {
    identity,
    id: chosen.id as RecordId<R["kind"]>,
    record: JSON.parse(chosen.body) as R,
    versions: group.map((row) => ({ id: row.id as RecordId, storedAt: row.stored_at })),
    isDefault: chosen === first,
    conflict: group.length > 1,
  };
}

function summaryOf(evidence: Versioned<RunRecord>): RunSummary {
  const completion = evidence.record.completion;
  return {
    ref: { suite: evidence.record.suite, key: evidence.record.key },
    identity: evidence.identity,
    status: {
      phase: "final",
      completion: completion.state === "known" ? completion.value : "unknown",
      record: evidence.id,
    },
    evidence,
  };
}

function describe(index: number, record: AnyRecord): Prepared {
  let runIdentity: string | null = null;
  let armId: string | null = null;
  let trial: string | null = null;
  switch (record.kind) {
    case "run":
      runIdentity = identityKey(record);
      break;
    case "observation":
      runIdentity = runIdentityKey(record.project, record.suite, {
        scheme: record.key.scheme,
        runId: record.key.runId,
      });
      armId = record.key.scheme === "native" ? record.key.armId : null;
      break;
    case "assessment":
      runIdentity = runIdentityKey(record.project, record.suite, record.run);
      armId = record.armId ?? null;
      break;
    case "evaluation":
      trial = record.trial;
      break;
    case "source":
    case "artifact":
      break;
  }
  return {
    index,
    record,
    id: recordId(record),
    identity: identityKey(record),
    body: canonicalJson(record),
    runIdentity,
    armId,
    trial,
    refs: recordReferences(record),
    locator: record.kind === "source" || record.kind === "artifact" ? record.locator : "",
    sourceId: record.kind === "source" ? "" : (record.source ?? ""),
    attempt: record.kind === "source" ? canonicalJson(record.attempt) : null,
  };
}
