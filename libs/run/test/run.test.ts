import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RunRefusedError } from "@assay/adapter-contract";
import type { Adapter } from "@assay/adapter-contract";
import type { RunAttempt, SourceRecord } from "@assay/records";
import type { Store } from "@assay/store";
import { alterSource, referenceAdapter } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import {
  InvalidRunOutputError,
  InvalidRunRequestError,
  ReplayRefusedError,
  ReplaySourceError,
  RunDispatchRefusedError,
  RunEvidenceNotImportedError,
  RunModeNotOfferedError,
  RunNotOfferedError,
  RunnerFailedError,
  replayRecordsAdded,
  run,
} from "../src/index";
import type { RunStoreSource } from "../src/index";
import { WHEN, declaring, fingerprintTree, recording, withRunner, withoutUsage } from "./support";

// Delegated runs through the reference adapter's synthetic runner, against a real SQLite store and
// real files. The runner writes its own native files; Assay imports them as `assay import` would.

const workspace = useWorkspace("demo");

const SMALL = { arms: ["A0-base"], scenarios: 2, repetitions: 2 };

function setup() {
  const store = workspace.open();
  const output = workspace.directory();
  return { store, output };
}

const live = { authorized: true, capUsd: 1 } as const;

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

describe("a mock run", () => {
  test("completes, lands in history with its attempt recorded, and spends nothing", async () => {
    const { store, output } = setup();
    const result = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      runId: "m-1",
      options: SMALL,
    });

    expect(result.outcome).toBe("completed");
    expect(result.status).toBe("stored");
    expect(result.preservation.preserved).toBe(true);
    expect(result.usage).toMatchObject({ calls: 4, cost: { basis: "not_billed" } });
    expect(result.runs).toHaveLength(1);
    const evidence = result.runs[0];
    expect(evidence?.key.runId).toBe("m-1");
    expect(evidence?.completion).toEqual({ state: "known", value: "completed" });
    expect(evidence?.origin).toBe("mock");
    expect(evidence?.outcomes.completed).toBe(4);
    expect(evidence?.lineage).toEqual({ derived: 0, independent: 4 });
    expect(evidence?.failures).toEqual([]);

    // The run is in the project's history, with the attempt on its source record.
    const [source] = store.listSources();
    const attempt = (source?.record as SourceRecord | undefined)?.attempt.operation as RunAttempt;
    expect(attempt).toMatchObject({
      name: "run",
      mode: "mock",
      outcome: "completed",
      decision: "allowed",
      destination: { kind: "local" },
      spend: { state: "not_required" },
      usage: { calls: 4, cost: { basis: "not_billed" } },
    });
    expect(result.operation).toEqual(attempt);
    expect(store.listRuns()).toHaveLength(1);
  });

  test("a later direct import of the same files is a no-op: same records, nothing new", async () => {
    const { store, output } = setup();
    const result = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      runId: "m-1",
      options: SMALL,
    });
    const before = { counts: store.counts(), sources: store.listSources().map((s) => s.id) };
    const location = result.runs[0]?.location as string;

    const imported = await referenceAdapter.import({
      project: store.project,
      location,
      importedAt: "2032-02-02T00:00:00Z",
    });
    const report = store.importRecords(imported.records);

    expect(report.stored).toBe(0);
    expect(report.conflicts).toBe(0);
    expect(report.importId).toBeUndefined();
    expect(store.counts()).toEqual(before.counts);
    expect(store.listSources().map((s) => s.id)).toEqual(before.sources);
  });

  test("a second delegated run is a second run", async () => {
    const { store, output } = setup();
    const request = {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      runId: "m-1",
      options: SMALL,
    };
    await run(store, referenceAdapter, request);
    // The runner will not overwrite a run, so a second delegated run is a different one.
    const second = await run(store, referenceAdapter, { ...request, runId: "m-2" });
    expect(second.status).toBe("stored");
    expect(store.listRuns()).toHaveLength(2);
  });

  test("passes the request to the runner, with no cap and no spend, and warns when the caller offered some", async () => {
    const { store, output } = setup();
    const { adapter, requests } = recording();
    const result = await run(store, adapter, {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      options: SMALL,
      spend: { authorized: true, capUsd: 5 },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ suite: "answers", mode: "mock", output, options: SMALL });
    expect(requests[0]?.capUsd).toBeUndefined();
    expect(result.operation.spend).toEqual({ state: "not_required" });
    expect(result.warnings.some((w) => /not used|ignored/i.test(w))).toBe(true);
  });
});

describe("files that were already imported", () => {
  test("a runner that reports files already in the history changes nothing and says they were already present", async () => {
    const { store, output } = setup();
    const first = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      runId: "m-1",
      options: SMALL,
    });
    const counts = store.counts();
    const again = withRunner(referenceAdapter, async () => ({
      outcome: "completed",
      locations: [first.runs[0]?.location as string],
      summary: null,
      warnings: [],
      usage: { calls: 0, cost: { basis: "not_billed" } },
    }));
    const second = await run(store, again, {
      suite: "answers",
      mode: "mock",
      ranAt: "2032-02-02T00:00:00Z",
      output,
    });
    expect(second.status).toBe("already_present");
    expect(store.counts()).toEqual(counts);
  });
});

describe("refusals", () => {
  test("a live request without authorization, a cap, or spend control is refused with every reason, and nothing runs", async () => {
    const { store, output } = setup();
    const { adapter, requests } = recording(
      declaring(referenceAdapter, { run: { canSpend: true, spendControl: "unsupported" } }),
    );
    const error = (await thrown(
      run(store, adapter, { suite: "answers", mode: "live", ranAt: WHEN, output, options: SMALL }),
    )) as RunDispatchRefusedError;

    expect(error).toBeInstanceOf(RunDispatchRefusedError);
    expect(error.refusals.map((r) => r.check).sort()).toEqual([
      "spend_authorization",
      "spend_cap",
      "spend_control",
    ]);
    expect(requests).toHaveLength(0);
    expect(store.counts().source.identities).toBe(0);
    expect(readdirSync(output)).toEqual([]);
  });

  test.each([
    ["authorization", { authorized: false, capUsd: 1 }, ["spend_authorization"]],
    ["a cap", { authorized: true }, ["spend_cap"]],
    ["both", undefined, ["spend_authorization", "spend_cap"]],
  ] as const)("a live request missing %s is refused for that reason alone", async (_name, spend, checks) => {
    const { store, output } = setup();
    const { adapter, requests } = recording();
    const error = (await thrown(
      run(store, adapter, {
        suite: "answers",
        mode: "live",
        ranAt: WHEN,
        output,
        options: SMALL,
        ...(spend === undefined ? {} : { spend }),
      }),
    )) as RunDispatchRefusedError;
    expect(error).toBeInstanceOf(RunDispatchRefusedError);
    expect(error.refusals.map((r) => r.check).sort()).toEqual([...checks]);
    expect(requests).toHaveLength(0);
  });

  test("a cap of zero or below is a malformed request, not a gate refusal", async () => {
    const { store, output } = setup();
    for (const capUsd of [0, -1, Number.NaN]) {
      const error = await thrown(
        run(store, referenceAdapter, {
          suite: "answers",
          mode: "live",
          ranAt: WHEN,
          output,
          spend: { authorized: true, capUsd },
        }),
      );
      expect(error).toBeInstanceOf(InvalidRunRequestError);
    }
  });

  test("an adapter that cannot spend has no live mode", async () => {
    const { store, output } = setup();
    const adapter = withoutUsage(
      declaring(referenceAdapter, { run: { canSpend: false }, origins: ["mock", "replay"] }),
    );
    const error = (await thrown(
      run(store, adapter, { suite: "answers", mode: "live", ranAt: WHEN, output, spend: live }),
    )) as RunModeNotOfferedError;
    expect(error).toBeInstanceOf(RunModeNotOfferedError);
    expect(error.offered).toEqual(["mock", "replay"]);
  });

  test("an adapter with no run offers nothing to delegate to", async () => {
    const { store, output } = setup();
    const { run: _run, ...rest } = referenceAdapter;
    const adapter = {
      ...rest,
      capabilities: {
        ...referenceAdapter.capabilities,
        operations: { ...referenceAdapter.capabilities.operations, run: undefined },
      },
    } as unknown as Adapter;
    const error = await thrown(run(store, adapter, { suite: "answers", mode: "mock", ranAt: WHEN, output }));
    expect(error).toBeInstanceOf(RunNotOfferedError);
  });

  test("a restricted project is refused with its reason, together with the other reasons, and nothing runs", async () => {
    const { store, output } = setup();
    store.restrict("held for a privacy review");
    const { adapter, requests } = recording();
    const error = (await thrown(
      run(store, adapter, { suite: "answers", mode: "live", ranAt: WHEN, output, options: SMALL }),
    )) as RunDispatchRefusedError;
    expect(error).toBeInstanceOf(RunDispatchRefusedError);
    expect(error.restricted).toBe(true);
    expect(error.denial.restriction?.reason).toBe("held for a privacy review");
    expect(error.refusals.length).toBeGreaterThan(1);
    expect(requests).toHaveLength(0);
    expect(readdirSync(output)).toEqual([]);
  });

  test("a restricted project refuses even a mock run", async () => {
    const { store, output } = setup();
    store.restrict("held for a privacy review");
    const error = (await thrown(
      run(store, referenceAdapter, { suite: "answers", mode: "mock", ranAt: WHEN, output }),
    )) as RunDispatchRefusedError;
    expect(error).toBeInstanceOf(RunDispatchRefusedError);
    expect(error.restricted).toBe(true);
  });
});

describe("a runner that sends evidence to a hosted destination", () => {
  const hosted = withoutUsage(
    declaring(referenceAdapter, {
      run: { canSpend: false, destination: { kind: "hosted", name: "runner-cloud" } },
    }),
  );
  const request = (output: string, runId: string) =>
    ({ suite: "answers", mode: "mock", ranAt: WHEN, output, runId, options: SMALL }) as const;

  test("is refused until the project enabled that destination in its store, and nothing runs meanwhile", async () => {
    const { store, output } = setup();
    const { adapter, requests } = recording(hosted);
    const error = (await thrown(run(store, adapter, request(output, "h-1")))) as RunDispatchRefusedError;
    expect(error).toBeInstanceOf(RunDispatchRefusedError);
    expect(error.refusals.map((r) => r.check)).toEqual(["destination_opt_in"]);
    expect(requests).toHaveLength(0);
    expect(store.listRuns()).toHaveLength(0);

    // Another destination is not this one.
    store.enableDestination("elsewhere");
    expect(await thrown(run(store, adapter, request(output, "h-1")))).toBeInstanceOf(RunDispatchRefusedError);

    store.enableDestination("runner-cloud", "owner agreed");
    const result = await run(store, adapter, request(output, "h-1"));
    expect(result.operation.destination).toEqual({ kind: "hosted", name: "runner-cloud", optedIn: true });
    expect(requests).toHaveLength(1);
  });

  test("is refused for a project that has no store yet, which has enabled nothing", async () => {
    const source: RunStoreSource = {
      project: "demo",
      existing: undefined,
      open: () => {
        throw new Error("nothing was to be stored");
      },
    };
    const error = await thrown(run(source, hosted, request(workspace.directory(), "h-2")));
    expect(error).toBeInstanceOf(RunDispatchRefusedError);
  });
});

describe("a malformed request", () => {
  test("is refused with every problem before anything is read or run", async () => {
    const { store, output } = setup();
    const { adapter, requests } = recording();
    const error = (await thrown(
      run(store, adapter, {
        suite: " ",
        mode: "turbo",
        ranAt: "yesterday",
        output,
        runId: "",
        replayFrom: ["x"],
      }),
    )) as InvalidRunRequestError;
    expect(error).toBeInstanceOf(InvalidRunRequestError);
    expect(error.problems.length).toBeGreaterThanOrEqual(5);
    expect(error.problems.join("\n")).toContain("turbo");
    expect(requests).toHaveLength(0);
    expect(readdirSync(output)).toEqual([]);
  });

  test("an unknown mode is malformed even when the adapter and the permission would allow anything", async () => {
    const { store, output } = setup();
    const error = await thrown(
      run(store, referenceAdapter, { suite: "answers", mode: "dry", ranAt: WHEN, output, spend: live }),
    );
    expect(error).toBeInstanceOf(InvalidRunRequestError);
  });

  test("a replay with nothing to replay from, and replayFrom on a mock, are malformed", async () => {
    const { store, output } = setup();
    expect(
      await thrown(run(store, referenceAdapter, { suite: "s", mode: "replay", ranAt: WHEN, output })),
    ).toBeInstanceOf(InvalidRunRequestError);
    expect(
      await thrown(
        run(store, referenceAdapter, { suite: "s", mode: "mock", ranAt: WHEN, output, replayFrom: ["x"] }),
      ),
    ).toBeInstanceOf(InvalidRunRequestError);
  });
});

describe("a live run", () => {
  test("authorized, capped, and supported: the cap reaches the runner and the attempt records it", async () => {
    const { store, output } = setup();
    const { adapter, requests } = recording();
    const result = await run(store, adapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "l-1",
      options: SMALL,
      spend: { authorized: true, capUsd: 1 },
    });
    expect(requests[0]).toMatchObject({ mode: "live", capUsd: 1 });
    expect(result.outcome).toBe("completed");
    expect(result.usage?.cost).toEqual({ basis: "billed", usd: 0.05 });
    expect(result.operation).toMatchObject({
      mode: "live",
      spend: { state: "authorized", control: "supported", capUsd: 1 },
    });
    expect(result.runs[0]?.origin).toBe("live");
    expect(result.runs[0]?.calls.billedUsd).toBe(0.05);
  });

  test("the cap stops the runner, and what it did before stopping is kept and its spend reported", async () => {
    const { store, output } = setup();
    const result = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "l-cap",
      options: SMALL,
      spend: { authorized: true, capUsd: 0.025 },
    });
    expect(result.outcome).toBe("interrupted");
    expect(result.reason).toContain("cap");
    expect(result.usage?.cost).toEqual({ basis: "billed", usd: 0.025 });
    expect(result.runs[0]?.outcomes.completed).toBe(2);
    expect(result.runs[0]?.outcomes.interrupted).toBe(2);
  });
});

describe("an interrupted or failed run", () => {
  const stopped = { ...SMALL, stopAfter: 2 };

  test("with incremental capture keeps what the runner wrote and says what is missing", async () => {
    const { store, output } = setup();
    const result = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      runId: "i-1",
      options: stopped,
    });
    expect(result.outcome).toBe("interrupted");
    expect(result.reason).toContain("2 of 4");
    expect(result.status).toBe("stored");
    expect(result.preservation.preserved).toBe(true);
    expect(result.preservation.statement).toContain("did not complete");
    const evidence = result.runs[0];
    expect(evidence?.completion).toEqual({ state: "known", value: "interrupted" });
    expect(evidence?.outcomes).toMatchObject({ completed: 2, interrupted: 2 });
    expect(evidence?.failures).toHaveLength(2);
    expect(result.operation.outcome).toBe("interrupted");
  });

  test("with end-of-run capture an unfinished run preserves nothing, and says so", async () => {
    const { store, output } = setup();
    const adapter = declaring(referenceAdapter, { capture: "end_of_run" });
    const result = await run(store, adapter, {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      runId: "i-2",
      options: stopped,
    });
    expect(result.outcome).toBe("interrupted");
    expect(result.status).toBe("nothing_preserved");
    expect(result.preservation.preserved).toBe(false);
    expect(result.preservation.imported).toEqual([]);
    expect(result.preservation.reported).toHaveLength(1);
    expect(result.preservation.statement).toContain("nothing was preserved");
    expect(result.runs).toEqual([]);
    expect(result.warnings.some((w) => w.includes("not imported"))).toBe(true);
    expect(store.counts().source.identities).toBe(0);
    expect(store.listRuns()).toEqual([]);
  });

  test("with end-of-run capture a completed run is kept in full", async () => {
    const { store, output } = setup();
    const adapter = declaring(referenceAdapter, { capture: "end_of_run" });
    const result = await run(store, adapter, {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      runId: "i-3",
      options: SMALL,
    });
    expect(result.status).toBe("stored");
    expect(result.runs[0]?.outcomes.completed).toBe(4);
  });

  test("a crashed runner is a failed run, and its spend is reported even though it did not finish", async () => {
    const { store, output } = setup();
    const result = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "f-1",
      options: { ...SMALL, stopAfter: 2, stopAs: "failed" },
      spend: live,
    });
    expect(result.outcome).toBe("failed");
    expect(result.operation.outcome).toBe("failed");
    expect(result.usage?.cost).toEqual({ basis: "billed", usd: 0.025 });
    // The reference format records an unfinished run, not why; the runner's own word is in `outcome`.
    expect(result.runs[0]?.completion).toEqual({ state: "known", value: "interrupted" });
  });

  test("a paid call whose outcome was never recorded makes the cost unknown, never zero, and is listed", async () => {
    const { store, output } = setup();
    const result = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "u-1",
      options: { ...SMALL, stopAfter: 2, paidCallInFlight: true },
      spend: live,
    });
    expect(result.usage?.cost.basis).toBe("unknown");
    const evidence = result.runs[0];
    expect(evidence?.calls.byStatus.unknown).toBe(1);
    expect(evidence?.failures.filter((f) => f.callsWithoutOutcome > 0)).toHaveLength(1);
    expect(result.operation.usage?.cost.basis).toBe("unknown");
  });

  test("interrupted before the first trial, by the caller's signal, keeps the empty run and spends nothing", async () => {
    const { store, output } = setup();
    const controller = new AbortController();
    // The interrupt arrives once the runner has been called (an interrupt before that never reaches it).
    const result = await run(
      store,
      withRunner(referenceAdapter, (request) => {
        controller.abort();
        return (referenceAdapter.run as NonNullable<Adapter["run"]>)(request);
      }),
      {
        suite: "answers",
        mode: "live",
        ranAt: WHEN,
        output,
        runId: "s-1",
        options: SMALL,
        spend: live,
        signal: controller.signal,
      },
    );
    expect(result.outcome).toBe("interrupted");
    expect(result.usage?.cost).toEqual({ basis: "billed", usd: 0 });
    expect(result.runs[0]?.outcomes.completed).toBe(0);
  });
});

describe("a replay", () => {
  async function earlier(store: ReturnType<typeof workspace.open>, output: string) {
    const first = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "orig",
      options: SMALL,
      spend: live,
    });
    return first.runs[0]?.location as string;
  }

  test("takes its results from the earlier run, links each trial to its original, and spends nothing new", async () => {
    const { store, output } = setup();
    const original = await earlier(store, output);
    const { adapter, requests } = recording();
    const result = await run(store, adapter, {
      suite: "answers",
      mode: "replay",
      ranAt: WHEN,
      output,
      runId: "rep-1",
      replayFrom: [original],
    });

    expect(requests[0]).toMatchObject({ mode: "replay", replayFrom: [original] });
    expect(requests[0]?.capUsd).toBeUndefined();
    expect(result.outcome).toBe("completed");
    expect(result.usage?.cost).toEqual({ basis: "not_billed" });
    const evidence = result.runs[0];
    expect(evidence?.origin).toBe("replay");
    expect(evidence?.lineage).toEqual({ derived: 4, independent: 0 });
    expect(evidence?.calls.billedUsd).toBe(0);
    expect(result.operation).toMatchObject({
      mode: "replay",
      spend: { state: "not_required" },
      replayFrom: [original],
    });
    expect(result.replayedFrom).toHaveLength(1);
    expect(result.replayedFrom[0]?.location).toBe(original);
    // Every replayed trial points at an original that is stored.
    const replayed = store.listObservations({
      run: { suite: "answers", key: { scheme: "native", runId: "rep-1" } },
    });
    expect(replayed).toHaveLength(4);
    for (const o of replayed) {
      expect(o.record.derivedFrom).toBeDefined();
      expect(store.getVersion(o.record.derivedFrom as never)).toBeDefined();
    }
  });

  test("a replay of runs not yet in the store imports them first", async () => {
    const { store, output } = setup();
    const other = workspace.open();
    const original = await earlier(other, output);
    expect(store.counts().source.identities).toBe(0);
    const result = await run(store, referenceAdapter, {
      suite: "answers",
      mode: "replay",
      ranAt: WHEN,
      output,
      runId: "rep-2",
      replayFrom: [original],
    });
    expect(result.replayedFrom[0]?.report.stored).toBeGreaterThan(0);
    expect(store.listRuns()).toHaveLength(2);
  });

  test("a replay of a location that cannot be imported is refused before anything runs", async () => {
    const { store, output } = setup();
    const { adapter, requests } = recording();
    const error = (await thrown(
      run(store, adapter, {
        suite: "answers",
        mode: "replay",
        ranAt: WHEN,
        output,
        replayFrom: [join(output, "missing")],
      }),
    )) as ReplaySourceError;
    expect(error).toBeInstanceOf(ReplaySourceError);
    expect(requests).toHaveLength(0);
  });
});

describe("a replay's earlier runs are taken in as strictly as the runner's own files", () => {
  /** An earlier run written by another store, whose location the replay will name. */
  async function earlierElsewhere(output: string): Promise<string> {
    const other = workspace.open();
    const first = await run(other, referenceAdapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "orig",
      options: SMALL,
      spend: live,
    });
    return first.runs[0]?.location as string;
  }

  /** The reference adapter whose import of `location` yields what `change` makes of the records. */
  const importing = (
    location: string,
    change: (records: Awaited<ReturnType<Adapter["import"]>>["records"]) => unknown[],
  ): Adapter => ({
    ...referenceAdapter,
    import: async (request) => {
      const imported = await referenceAdapter.import(request);
      return request.location === location
        ? { ...imported, records: change(imported.records) as typeof imported.records }
        : imported;
    },
  });

  const replay = (output: string, location: string) => ({
    suite: "answers",
    mode: "replay",
    ranAt: WHEN,
    output,
    runId: "rep-x",
    replayFrom: [location],
  });

  test("a record that is not valid refuses the replay, writes nothing, and the runner is never called", async () => {
    const { store, output } = setup();
    const location = await earlierElsewhere(output);
    const { adapter, requests } = recording(
      importing(location, (records) => [...records, { kind: "observation", nonsense: true }]),
    );
    const error = (await thrown(run(store, adapter, replay(output, location)))) as ReplaySourceError;
    expect(error).toBeInstanceOf(ReplaySourceError);
    expect(error.location).toBe(location);
    expect(error.problems.join(" ")).toContain("record ");
    expect(error.replayImported).toEqual([]);
    expect(error.conflicts).toBe(0);
    expect(requests).toHaveLength(0);
    expect(store.counts().source.identities).toBe(0);
  });

  test("two source records refuse it", async () => {
    const { store, output } = setup();
    const location = await earlierElsewhere(output);
    const { adapter, requests } = recording(
      importing(location, (records) => [...records, records.find((r) => r.kind === "source")]),
    );
    const error = (await thrown(run(store, adapter, replay(output, location)))) as ReplaySourceError;
    expect(error).toBeInstanceOf(ReplaySourceError);
    expect(error.problems.join(" ")).toContain("2 source records, not exactly one");
    expect(requests).toHaveLength(0);
    expect(store.counts().source.identities).toBe(0);
  });

  test("a source that already states an operation refuses it", async () => {
    const { store, output } = setup();
    const location = await earlierElsewhere(output);
    const { adapter, requests } = recording(
      importing(location, (records) =>
        records.map((r) =>
          r.kind === "source"
            ? {
                ...r,
                attempt: {
                  ...r.attempt,
                  operation: {
                    name: "run",
                    mode: "mock",
                    outcome: "completed",
                    decision: "allowed",
                    destination: { kind: "local" },
                    spend: { state: "not_required" },
                  },
                },
              }
            : r,
        ),
      ),
    );
    const error = (await thrown(run(store, adapter, replay(output, location)))) as ReplaySourceError;
    expect(error.problems.join(" ")).toContain("already states an operation");
    expect(requests).toHaveLength(0);
    expect(store.counts().source.identities).toBe(0);
  });

  test("every source is judged before any is written: a bad second one leaves the first unwritten", async () => {
    const { store, output } = setup();
    const good = await earlierElsewhere(output);
    const bad = join(output, "missing");
    const { adapter, requests } = recording();
    const error = (await thrown(
      run(store, adapter, { ...replay(output, good), replayFrom: [good, bad] }),
    )) as ReplaySourceError;
    expect(error.location).toBe(bad);
    expect(error.replayImported).toEqual([]);
    expect(requests).toHaveLength(0);
    expect(store.counts().source.identities).toBe(0);
  });

  test("a source that conflicts with stored evidence refuses the replay before the runner is called", async () => {
    const { store, output } = setup();
    const location = await earlierElsewhere(output);
    const first = await referenceAdapter.import({ project: store.project, location, importedAt: WHEN });
    store.importRecords(first.records);
    alterSource(location);
    const { adapter, requests } = recording();
    const error = (await thrown(run(store, adapter, replay(output, location)))) as ReplaySourceError;
    expect(error).toBeInstanceOf(ReplaySourceError);
    expect(error.conflicts).toBeGreaterThan(0);
    expect(error.problems.join(" ")).toContain("differ from evidence already stored");
    expect(error.replayImported).toHaveLength(1);
    expect(error.replayImported[0]?.report.conflicts).toBe(error.conflicts);
    expect(requests).toHaveLength(0);
    // The first-stored evidence is still the one run in the history, and nothing was run.
    expect(store.listRuns()).toHaveLength(1);
  });
});

describe("an interrupt before the runner is called", () => {
  async function earlierElsewhere(output: string, runId: string): Promise<string> {
    const other = workspace.open();
    const first = await run(other, referenceAdapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId,
      options: SMALL,
      spend: live,
    });
    return first.runs[0]?.location as string;
  }
  const replay = (output: string, ...locations: string[]) => ({
    suite: "answers",
    mode: "replay",
    ranAt: WHEN,
    output,
    runId: "rep-i",
    replayFrom: locations,
  });

  test("a signal already aborted does not start the runner: the run is interrupted and nothing was run", async () => {
    const { store, output } = setup();
    const controller = new AbortController();
    controller.abort();
    const { adapter, requests } = recording();
    const result = await run(store, adapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      options: SMALL,
      spend: live,
      signal: controller.signal,
    });
    expect(requests).toHaveLength(0);
    expect(result.outcome).toBe("interrupted");
    expect(result.reason).toContain(
      "interrupted before the runner was called: nothing was run and nothing was spent",
    );
    expect(result.status).toBe("nothing_preserved");
    expect(result.preservation.preserved).toBe(false);
    expect(result.runs).toEqual([]);
    expect(result.attempts).toEqual([]);
    expect(result.usage).toEqual({ calls: 0, cost: { basis: "billed", usd: 0 } });
    expect(result.operation).toMatchObject({ mode: "live", outcome: "interrupted" });
    expect(result.replayedFrom).toEqual([]);
    expect(readdirSync(output)).toEqual([]);
    expect(store.counts().source.identities).toBe(0);
  });

  test("a signal aborted while a replay source is read stops before anything is stored or run", async () => {
    const { store, output } = setup();
    const first = await earlierElsewhere(output, "orig-1");
    const second = await earlierElsewhere(output, "orig-2");
    const controller = new AbortController();
    const { adapter, requests } = recording({
      ...referenceAdapter,
      import: async (request) => {
        controller.abort();
        return referenceAdapter.import(request);
      },
    });
    const result = await run(store, adapter, { ...replay(output, first, second), signal: controller.signal });
    expect(requests).toHaveLength(0);
    expect(result.outcome).toBe("interrupted");
    expect(result.reason).toContain("none of the 2 earlier runs the replay draws from had been imported");
    expect(result.usage).toEqual({ calls: 0, cost: { basis: "not_billed" } });
    expect(result.replayedFrom).toEqual([]);
    expect(store.counts().source.identities).toBe(0);
    expect(existsSync(join(output, "rep-i"))).toBe(false);
  });

  test("a signal aborted between the imports keeps and reports the earlier runs already imported, and runs nothing", async () => {
    const { store, output } = setup();
    const first = await earlierElsewhere(output, "orig-1");
    const second = await earlierElsewhere(output, "orig-2");
    const controller = new AbortController();
    // The store takes the first source's records, and the interrupt arrives right after.
    const interrupting = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === "importRecords") {
          return (...args: Parameters<Store["importRecords"]>) => {
            const report = target.importRecords(...args);
            controller.abort();
            return report;
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Store;
    const { adapter, requests } = recording();
    const result = await run(interrupting, adapter, {
      ...replay(output, first, second),
      signal: controller.signal,
    });
    expect(requests).toHaveLength(0);
    expect(result.outcome).toBe("interrupted");
    expect(result.reason).toContain(
      `1 of the 2 earlier runs the replay draws from was imported and stays stored (${first})`,
    );
    expect(result.replayedFrom.map((r) => r.location)).toEqual([first]);
    expect(result.replayedFrom[0]?.report.stored).toBeGreaterThan(0);
    expect(result.preservation.statement).toContain(first);
    expect(store.listRuns().map((r) => r.ref.key.runId)).toEqual(["orig-1"]);
    expect(existsSync(join(output, "rep-i"))).toBe(false);
  });

  test("a signal aborted after the sources were imported does not start the runner either", async () => {
    const { store, output } = setup();
    const first = await earlierElsewhere(output, "orig-1");
    const controller = new AbortController();
    const interrupting = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === "importRecords") {
          return (...args: Parameters<Store["importRecords"]>) => {
            const report = target.importRecords(...args);
            controller.abort();
            return report;
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Store;
    const { adapter, requests } = recording();
    const result = await run(interrupting, adapter, { ...replay(output, first), signal: controller.signal });
    expect(requests).toHaveLength(0);
    expect(result.outcome).toBe("interrupted");
    expect(result.replayedFrom).toHaveLength(1);
    expect(store.listRuns()).toHaveLength(1);
  });
});

describe("what an import reports as its source version", () => {
  async function earlierElsewhere(output: string): Promise<string> {
    const other = workspace.open();
    const first = await run(other, referenceAdapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "orig",
      options: SMALL,
      spend: live,
    });
    return first.runs[0]?.location as string;
  }
  const replay = (output: string, location: string) => ({
    suite: "answers",
    mode: "replay",
    ranAt: WHEN,
    output,
    runId: "rep-v",
    replayFrom: [location],
  });
  const reporting = (sourceVersion: unknown): Adapter => ({
    ...referenceAdapter,
    import: async (request) => {
      const imported = await referenceAdapter.import(request);
      return { ...imported, sourceVersion } as typeof imported;
    },
  });

  for (const [name, version, said] of [
    ["missing", undefined, "reported no source version"],
    ["not text", 3, "reported no source version"],
    ["blank", "  ", "reported no source version"],
    ["one the adapter does not read", "99", "which is not one the adapter reads"],
  ] as const) {
    test(`a replay source whose version is ${name} refuses the replay, stores nothing, and the runner is never called`, async () => {
      const { store, output } = setup();
      const location = await earlierElsewhere(output);
      const { adapter, requests } = recording(reporting(version));
      const error = (await thrown(run(store, adapter, replay(output, location)))) as ReplaySourceError;
      expect(error).toBeInstanceOf(ReplaySourceError);
      expect(error.location).toBe(location);
      expect(error.problems.join(" ")).toContain(said);
      expect(error.replayImported).toEqual([]);
      expect(requests).toHaveLength(0);
      expect(store.counts().source.identities).toBe(0);
    });
  }

  test("the runner's own files are judged the same way", async () => {
    const { store, output } = setup();
    const { adapter } = recording(reporting(undefined));
    const error = (await thrown(
      run(store, adapter, { suite: "answers", mode: "mock", ranAt: WHEN, output, options: SMALL }),
    )) as RunEvidenceNotImportedError;
    expect(error).toBeInstanceOf(RunEvidenceNotImportedError);
    expect(error.problems.join(" ")).toContain("reported no source version");
    expect(store.counts().source.identities).toBe(0);
  });
});

describe("what a replay leaves behind when it then fails", () => {
  async function earlierElsewhere(output: string): Promise<string> {
    const other = workspace.open();
    const first = await run(other, referenceAdapter, {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "orig",
      options: SMALL,
      spend: live,
    });
    return first.runs[0]?.location as string;
  }
  const replay = (output: string, location: string) => ({
    suite: "answers",
    mode: "replay",
    ranAt: WHEN,
    output,
    replayFrom: [location],
  });
  const frozen = (): Adapter =>
    withRunner(referenceAdapter, () => {
      throw new RunRefusedError("this suite is frozen");
    });

  test("the adapter's refusal of a replay carries the earlier runs that were imported, and they stay", async () => {
    const { store, output } = setup();
    const location = await earlierElsewhere(output);
    const error = (await thrown(run(store, frozen(), replay(output, location)))) as ReplayRefusedError;
    expect(error).toBeInstanceOf(ReplayRefusedError);
    expect(error.reason).toBe("this suite is frozen");
    expect(error.cause).toBeInstanceOf(RunRefusedError);
    expect(error.replayImported).toHaveLength(1);
    expect(error.replayImported[0]?.location).toBe(location);
    expect(replayRecordsAdded(error.replayImported)).toBeGreaterThan(0);
    // They are in the store, though nothing was run.
    expect(store.listRuns()).toHaveLength(1);
  });

  test("a replay whose earlier runs were already stored says it added nothing", async () => {
    const { store, output } = setup();
    const location = await earlierElsewhere(output);
    const first = await referenceAdapter.import({ project: store.project, location, importedAt: WHEN });
    store.importRecords(first.records);
    const error = (await thrown(run(store, frozen(), replay(output, location)))) as ReplayRefusedError;
    expect(error.replayImported[0]?.report.stored).toBe(0);
    expect(replayRecordsAdded(error.replayImported)).toBe(0);
  });

  test("a runner that throws, a result that is not acceptable, and files that cannot be imported all carry them", async () => {
    const { store, output } = setup();
    const location = await earlierElsewhere(output);
    const crashed = (await thrown(
      run(
        store,
        withRunner(referenceAdapter, () => {
          throw new Error("the runner crashed");
        }),
        replay(output, location),
      ),
    )) as RunnerFailedError;
    expect(crashed).toBeInstanceOf(RunnerFailedError);
    expect(crashed.replayImported).toHaveLength(1);

    const invalid = (await thrown(
      run(
        store,
        withRunner(referenceAdapter, async () => ({ outcome: "completed" }) as never),
        replay(output, location),
      ),
    )) as InvalidRunOutputError;
    expect(invalid).toBeInstanceOf(InvalidRunOutputError);
    expect(invalid.replayImported).toHaveLength(1);

    const damaged = withRunner(referenceAdapter, async (request) => {
      const result = await (referenceAdapter.run as NonNullable<Adapter["run"]>)(request);
      for (const l of result.locations) rmSync(join(l, "trials.jsonl"));
      return result;
    });
    const unreadable = (await thrown(
      run(store, damaged, { ...replay(output, location), runId: "rep-d" }),
    )) as RunEvidenceNotImportedError;
    expect(unreadable).toBeInstanceOf(RunEvidenceNotImportedError);
    expect(unreadable.replayImported).toHaveLength(1);
    // Only the earlier run is stored; none of the replay's own records are.
    expect(store.listRuns()).toHaveLength(1);
  });

  test("a mock refusal is still the adapter's own error, with no replay to report", async () => {
    const { store, output } = setup();
    const error = await thrown(run(store, frozen(), { suite: "answers", mode: "mock", ranAt: WHEN, output }));
    expect(error).toBeInstanceOf(RunRefusedError);
    expect(error).not.toBeInstanceOf(ReplayRefusedError);
  });
});

describe("a store source is opened only when something is to be stored", () => {
  function lazy(): RunStoreSource & { readonly opened: () => Store | undefined } {
    let made: Store | undefined;
    return {
      project: "demo",
      existing: undefined,
      open: () => {
        made ??= workspace.open();
        return made;
      },
      opened: () => made,
    };
  }

  test("a refusal by the adapter, a crash, a gate refusal, and a run that preserved nothing never open it", async () => {
    const output = workspace.directory();
    const refused = lazy();
    await thrown(
      run(
        refused,
        withRunner(referenceAdapter, () => {
          throw new RunRefusedError("this suite is frozen");
        }),
        { suite: "answers", mode: "mock", ranAt: WHEN, output },
      ),
    );
    const crashed = lazy();
    await thrown(
      run(
        crashed,
        withRunner(referenceAdapter, () => {
          throw new Error("boom");
        }),
        { suite: "answers", mode: "mock", ranAt: WHEN, output },
      ),
    );
    const gated = lazy();
    await thrown(run(gated, referenceAdapter, { suite: "answers", mode: "live", ranAt: WHEN, output }));
    const nothing = lazy();
    const result = await run(nothing, declaring(referenceAdapter, { capture: "end_of_run" }), {
      suite: "answers",
      mode: "live",
      ranAt: WHEN,
      output,
      runId: "np-1",
      options: { ...SMALL, stopAfter: 1 },
      spend: live,
    });
    expect(result.status).toBe("nothing_preserved");
    for (const source of [refused, crashed, gated, nothing]) expect(source.opened()).toBeUndefined();
  });

  test("a run with something to store opens it once and stores into it", async () => {
    const output = workspace.directory();
    const source = lazy();
    const result = await run(source, referenceAdapter, {
      suite: "answers",
      mode: "mock",
      ranAt: WHEN,
      output,
      options: SMALL,
    });
    expect(result.status).toBe("stored");
    expect(source.opened()?.listRuns()).toHaveLength(1);
  });
});

describe("a runner that misbehaves", () => {
  test("a runner that throws is reported, with the spend unknown for a live run", async () => {
    const { store, output } = setup();
    const adapter = withRunner(referenceAdapter, () => {
      throw new Error("the runner crashed");
    });
    const live_ = (await thrown(
      run(store, adapter, { suite: "answers", mode: "live", ranAt: WHEN, output, spend: live }),
    )) as RunnerFailedError;
    expect(live_).toBeInstanceOf(RunnerFailedError);
    expect(live_.spendUnknown).toBe(true);
    expect(live_.usage).toBeUndefined();
    expect(live_.message).toContain("the runner crashed");
    const mock = (await thrown(
      run(store, adapter, { suite: "answers", mode: "mock", ranAt: WHEN, output }),
    )) as RunnerFailedError;
    expect(mock.spendUnknown).toBe(false);
    expect(store.counts().source.identities).toBe(0);
  });

  test("the adapter's own refusal passes through and is not a failure", async () => {
    const { store, output } = setup();
    const adapter = withRunner(referenceAdapter, () => {
      throw new RunRefusedError("this suite is frozen");
    });
    const error = await thrown(run(store, adapter, { suite: "answers", mode: "mock", ranAt: WHEN, output }));
    expect(error).toBeInstanceOf(RunRefusedError);
  });

  test("a result that is not a well-formed result is refused, and the usage it did report is kept", async () => {
    const { store, output } = setup();
    const adapter = withRunner(referenceAdapter, async (request) => ({
      ...(await (referenceAdapter.run as NonNullable<Adapter["run"]>)(request)),
      outcome: "interrupted" as const,
    }));
    const error = (await thrown(
      run(store, adapter, {
        suite: "answers",
        mode: "live",
        ranAt: WHEN,
        output,
        spend: live,
        options: SMALL,
      }),
    )) as InvalidRunOutputError;
    expect(error).toBeInstanceOf(InvalidRunOutputError);
    expect(error.problems.join(" ")).toContain("must say why");
    expect(error.usage?.cost).toEqual({ basis: "billed", usd: 0.05 });
    expect(error.spendUnknown).toBe(false);
    expect(error.locations).toHaveLength(1);
    expect(store.counts().source.identities).toBe(0);
  });

  test("a live result with no usage is refused and the spend is unknown", async () => {
    const { store, output } = setup();
    const adapter = withoutUsage(referenceAdapter);
    const error = (await thrown(
      run(store, adapter, {
        suite: "answers",
        mode: "live",
        ranAt: WHEN,
        output,
        spend: live,
        options: SMALL,
      }),
    )) as InvalidRunOutputError;
    expect(error).toBeInstanceOf(InvalidRunOutputError);
    expect(error.spendUnknown).toBe(true);
  });

  test("returned files that fail verification are not stored, and the error says where they are", async () => {
    const { store, output } = setup();
    const adapter = withRunner(referenceAdapter, async (request) => {
      const result = await (referenceAdapter.run as NonNullable<Adapter["run"]>)(request);
      for (const location of result.locations) rmSync(join(location, "trials.jsonl"));
      return result;
    });
    const error = (await thrown(
      run(store, adapter, {
        suite: "answers",
        mode: "live",
        ranAt: WHEN,
        output,
        spend: live,
        options: SMALL,
      }),
    )) as RunEvidenceNotImportedError;
    expect(error).toBeInstanceOf(RunEvidenceNotImportedError);
    expect(error.usage?.cost).toEqual({ basis: "billed", usd: 0.05 });
    expect(error.locations).toHaveLength(1);
    expect(existsSync(error.locations[0] as string)).toBe(true);
    expect(store.counts().source.identities).toBe(0);
  });

  test("a runner that ignores the mode and makes live calls in a mock run is refused, and nothing is stored", async () => {
    const { store, output } = setup();
    const adapter = withRunner(referenceAdapter, (request) =>
      (referenceAdapter.run as NonNullable<Adapter["run"]>)({
        ...request,
        mode: "live",
        capUsd: 1,
      }).then((result) => ({ ...result, usage: { calls: 0, cost: { basis: "not_billed" as const } } })),
    );
    const error = (await thrown(
      run(store, adapter, { suite: "answers", mode: "mock", ranAt: WHEN, output, options: SMALL }),
    )) as RunEvidenceNotImportedError;
    expect(error).toBeInstanceOf(RunEvidenceNotImportedError);
    expect(error.problems.join(" ")).toContain("did not honor the mode");
    expect(store.counts().source.identities).toBe(0);
  });

  test("an adapter whose import yields no source record is refused", async () => {
    const { store, output } = setup();
    const adapter: Adapter = {
      ...referenceAdapter,
      import: async (request) => {
        const imported = await referenceAdapter.import(request);
        return { ...imported, records: imported.records.filter((r) => r.kind !== "source") };
      },
    };
    const error = await thrown(
      run(store, adapter, { suite: "answers", mode: "mock", ranAt: WHEN, output, options: SMALL }),
    );
    expect(error).toBeInstanceOf(RunEvidenceNotImportedError);
  });
});

describe("a refusal leaves everything as it was", () => {
  test("no files in the output, nothing in the store", async () => {
    const { store, output } = setup();
    const before = fingerprintTree(output);
    await thrown(run(store, referenceAdapter, { suite: "answers", mode: "live", ranAt: WHEN, output }));
    await thrown(run(store, referenceAdapter, { suite: "", mode: "mock", ranAt: WHEN, output }));
    expect(fingerprintTree(output)).toEqual(before);
    expect(store.counts().source.identities).toBe(0);
  });
});
