import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isUnsupportedSourceVersion } from "@assay/adapter-contract";
import type { Adapter, AssessOutput, ImportOutput, ImportRequest } from "@assay/adapter-contract";
import type { AnyRecord } from "@assay/records";
import {
  ASSESS_CHECK_NAMES,
  CHECK_NAMES,
  RUN_CHECK_NAMES,
  checkAdapter,
  referenceAdapter,
  referenceFixtures,
  syntheticJudgeAdapter,
  writeFrameworkRun,
} from "../src/index";
import type { CheckName, CheckResult } from "../src/index";

// A conformance suite that cannot fail proves nothing, so these adapters are each wrong in one way
// and the suite has to say which.

const adapterWith = (change: (output: ImportOutput, request: ImportRequest) => ImportOutput): Adapter => ({
  ...referenceAdapter,
  import: async (request) => change(await referenceAdapter.import(request), request),
});

const mapRecords = (output: ImportOutput, change: (record: AnyRecord) => AnyRecord): ImportOutput => ({
  ...output,
  records: output.records.map(change),
});

const failures = (results: readonly CheckResult[]): CheckName[] =>
  results.filter((r) => !r.ok).map((r) => r.name);

describe("the conformance suite", () => {
  test("passes the reference adapter on every check", async () => {
    const results = await checkAdapter(referenceAdapter, referenceFixtures);
    expect(failures(results)).toEqual([]);
    expect(results.every((r) => !r.skipped)).toBe(true);
  });

  test("skips the conflict check when the fixtures cannot alter a source", async () => {
    const { alter: _alter, ...withoutAlter } = referenceFixtures;
    const results = await checkAdapter(referenceAdapter, withoutAlter);
    expect(failures(results)).toEqual([]);
    expect(results.filter((r) => r.skipped).map((r) => r.name)).toEqual([
      "keeps an altered copy as a conflict",
    ]);
  });

  test("catches an adapter that reads a source version it should refuse", async () => {
    const lenient: Adapter = {
      ...referenceAdapter,
      import: async (request) => {
        try {
          return await referenceAdapter.import(request);
        } catch (error) {
          if (isUnsupportedSourceVersion(error)) return { sourceVersion: "1", records: [] };
          throw error;
        }
      },
    };
    expect(failures(await checkAdapter(lenient, referenceFixtures))).toEqual([
      "refuses unknown source versions",
    ]);
  });

  test("catches evidence that depends on when it was imported", async () => {
    const clocked = adapterWith((output, request) =>
      mapRecords(output, (record) =>
        record.kind === "run"
          ? {
              ...record,
              warnings: [
                ...record.warnings,
                { code: "imported", message: `imported at ${request.importedAt}` },
              ],
            }
          : record,
      ),
    );
    expect(failures(await checkAdapter(clocked, referenceFixtures))).toEqual([
      "reimport is a no-op",
      "reads the same source from two locations as one execution",
      "emits the same records every time",
      "a mock run completes and its output imports as a direct import would",
    ]);
  });

  test("catches evidence that depends on where the source was read from", async () => {
    const located = adapterWith((output, request) =>
      mapRecords(output, (record) =>
        record.kind === "run"
          ? { ...record, warnings: [...record.warnings, { code: "read_from", message: request.location }] }
          : record,
      ),
    );
    const failed = failures(await checkAdapter(located, referenceFixtures));
    expect(failed).toContain("reads the same source from two locations as one execution");
    expect(failed).toContain("emits the same records every time");
    expect(failed).not.toContain("reimport is a no-op");
  });

  test("catches records that are not valid", async () => {
    const invalid = adapterWith((output) =>
      mapRecords(output, (record) =>
        record.kind === "observation" ? ({ ...record, outcome: "exploded" } as never) : record,
      ),
    );
    expect(failures(await checkAdapter(invalid, referenceFixtures))).toContain("emits valid records");
  });

  test("catches a source identity that was lost", async () => {
    const lossy = adapterWith((output) => {
      const dropped = output.records.find((r) => r.kind === "observation");
      return { ...output, records: output.records.filter((r) => r !== dropped) };
    });
    expect(failures(await checkAdapter(lossy, referenceFixtures))).toContain("preserves source identities");
  });

  test("catches an adapter that does not declare what it emits", async () => {
    const undeclared: Adapter = {
      ...referenceAdapter,
      metrics: [],
      capabilities: { ...referenceAdapter.capabilities, origins: ["mock"] },
    };
    const result = (await checkAdapter(undeclared, referenceFixtures)).find(
      (r) => r.name === "keeps its records within its declaration",
    );
    expect(result?.ok).toBe(false);
    expect(result?.problems.join("\n")).toContain("not declared");
    expect(result?.problems.join("\n")).toContain("origin live");
  });

  test("catches an adapter written against another contract version", async () => {
    const stale: Adapter = { ...referenceAdapter, contractVersion: 99 };
    const [first] = await checkAdapter(stale, referenceFixtures, {
      only: ["declares a compatible contract and capabilities"],
    });
    expect(first?.ok).toBe(false);
    expect(first?.problems[0]).toContain("contract version");
  });

  test("catches an altered copy that is silently merged", async () => {
    // An adapter that looks only at the run header, and vouches for the source by that alone, cannot see the change.
    const blind = adapterWith((output) => ({
      ...output,
      records: output.records
        .filter((r) => r.kind === "source" || r.kind === "run")
        .map((r) => (r.kind === "source" ? { ...r, contentDigest: `sha256:${"0".repeat(64)}` as const } : r)),
    }));
    const failed = failures(await checkAdapter(blind, { ...referenceFixtures }));
    expect(failed).toContain("keeps an altered copy as a conflict");
  });
});

// An adapter that offers `assess` is held to the assess checks too, and one that does not is held to
// exactly the nine import checks.
describe("the assess checks", () => {
  const importOnly = (): Adapter => {
    const { assess: _assess, run: _run, ...rest } = referenceAdapter;
    return { ...rest, capabilities: { ...rest.capabilities, operations: { import: { canSpend: false } } } };
  };
  const withAssess = (assess: NonNullable<Adapter["assess"]>): Adapter => ({ ...referenceAdapter, assess });

  test("an import-only adapter has exactly the nine import checks", async () => {
    const results = await checkAdapter(importOnly(), referenceFixtures);
    expect(results.map((r) => r.name)).toEqual([...CHECK_NAMES]);
    expect(results).toHaveLength(9);
    expect(failures(results)).toEqual([]);
  });

  test("an adapter that declares assess and run also gets the seven assess checks and the four run checks, and the reference passes them all", async () => {
    const results = await checkAdapter(referenceAdapter, referenceFixtures);
    expect(results.map((r) => r.name)).toEqual([...CHECK_NAMES, ...ASSESS_CHECK_NAMES, ...RUN_CHECK_NAMES]);
    expect(failures(results)).toEqual([]);
  });

  test("the synthetic model-based judge passes them too, and declares that it spends", async () => {
    const judge = syntheticJudgeAdapter();
    const results = await checkAdapter(
      judge,
      { ...referenceFixtures, assess: { evaluator: { id: "synthetic-judge" } } },
      {
        only: [...ASSESS_CHECK_NAMES],
      },
    );
    expect(results).toHaveLength(7);
    expect(failures(results)).toEqual([]);
    expect(judge.capabilities.operations.assess?.canSpend).toBe(true);
  });

  test("reports that the fixtures name no scorer to ask for", async () => {
    const { assess: _assess, ...without } = referenceFixtures;
    const failed = (await checkAdapter(referenceAdapter, without, { only: [...ASSESS_CHECK_NAMES] })).flatMap(
      (r) => r.problems,
    );
    expect(failed.join("\n")).toContain("fixtures.assess");
  });

  test("catches an adapter that mutates the evidence it was given", async () => {
    const mutating = withAssess(async (request) => {
      (request.run.record.warnings as unknown[]).push({ code: "tampered", message: "x" });
      return referenceAdapter.assess?.(request) as Promise<AssessOutput>;
    });
    expect(failures(await checkAdapter(mutating, referenceFixtures))).toContain(
      "assess never mutates the evidence it is given",
    );
  });

  test("catches an adapter whose result depends on more than its input", async () => {
    let calls = 0;
    const drifting = withAssess(async (request) => {
      calls += 1;
      return referenceAdapter.assess?.({
        ...request,
        label: request.label,
        settings: { n: calls },
      }) as Promise<AssessOutput>;
    });
    const failed = failures(await checkAdapter(drifting, referenceFixtures));
    expect(failed).toContain("assess is deterministic for equal input");
  });

  test("catches an adapter that scores bytes it knew had changed", async () => {
    const forgiving = withAssess(async (request) => {
      const patched = {
        ...request,
        trials: request.trials.map((t) => ({
          ...t,
          outputs: t.outputs.map((o) => ({
            ...o,
            bytes: async () => {
              try {
                return await o.bytes();
              } catch {
                return new TextEncoder().encode(`${t.identity} ${t.identity}`);
              }
            },
          })),
        })),
      };
      return referenceAdapter.assess?.(patched) as Promise<AssessOutput>;
    });
    expect(failures(await checkAdapter(forgiving, referenceFixtures))).toContain(
      "assess refuses altered evidence",
    );
  });

  test("catches an adapter that scores a subset of what it was handed without saying so, or nothing at all", async () => {
    const dropping = withAssess(async (request) => {
      const output = (await referenceAdapter.assess?.(request)) as AssessOutput;
      const dropped = output.records.find((r) => r.kind === "evaluation");
      if (dropped?.kind !== "evaluation") throw new Error("the reference scored nothing");
      return {
        records: output.records
          .filter((r) => r !== dropped)
          .map((r) =>
            r.kind === "assessment"
              ? { ...r, members: r.members.filter((m) => m.trial !== dropped.trial) }
              : r,
          ),
      };
    });
    const subset = await checkAdapter(dropping, referenceFixtures, { only: [...ASSESS_CHECK_NAMES] });
    expect(failures(subset)).toContain("assess accounts for every trial it was handed");
    expect(
      subset.find((r) => r.name === "assess accounts for every trial it was handed")?.problems.join("\n"),
    ).toContain("neither scored nor listed in settings.unassessed");

    const nothing = withAssess(async (request) => {
      const output = (await referenceAdapter.assess?.(request)) as AssessOutput;
      return {
        records: output.records
          .filter((r) => r.kind === "assessment")
          .map((r) => (r.kind === "assessment" ? { ...r, members: [] } : r)),
      };
    });
    expect(
      failures(await checkAdapter(nothing, referenceFixtures, { only: [...ASSESS_CHECK_NAMES] })),
    ).toContain("assess accounts for every trial it was handed");
  });

  test("the altered-evidence check changes a copy of its own, whatever directory the fixture writes to", async () => {
    // A fixture that ignores the fresh directory it is given and returns one shared source.
    const shared = mkdtempSync(join(tmpdir(), "assay-shared-fixture-"));
    try {
      const built = writeFrameworkRun(shared, {
        runId: "shared-run",
        arms: ["A0-base"],
        scenarios: 2,
        repetitions: 1,
        git: { commit: "aaa1111", dirty: false, changedPaths: [] },
      });
      const files = (): Record<string, string> => {
        const found: Record<string, string> = {};
        const walk = (directory: string): void => {
          for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) walk(path);
            else found[path] = readFileSync(path).toString("base64");
          }
        };
        walk(shared);
        return found;
      };
      const before = files();
      const results = await checkAdapter(
        referenceAdapter,
        {
          ...referenceFixtures,
          valid: () => ({
            location: built.location,
            runs: [{ scheme: "native", runId: built.runId }],
            observations: built.trials.map((t) => t.observation),
          }),
        },
        { only: ["assess refuses altered evidence"] },
      );
      expect(failures(results)).toEqual([]);
      expect(files()).toEqual(before);
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  test("catches an assessment that is not a new one", async () => {
    const replacing = withAssess(async (request) => {
      const output = (await referenceAdapter.assess?.(request)) as AssessOutput;
      return {
        records: output.records.map((r) =>
          r.kind === "assessment"
            ? { ...r, label: request.basis.record.label, evaluator: request.basis.record.evaluator }
            : r,
        ),
      };
    });
    const failed = (await checkAdapter(replacing, referenceFixtures)).filter((r) => !r.ok);
    expect(failed.map((r) => r.name)).toContain(
      "assess emits a new assessment with its own evaluator identity",
    );
  });

  test("catches usage that does not match what the adapter declares", async () => {
    const quiet = withAssess(async (request) => ({
      ...((await referenceAdapter.assess?.(request)) as AssessOutput),
      usage: { calls: 1, cost: { basis: "not_billed" } },
    }));
    expect(failures(await checkAdapter(quiet, referenceFixtures))).toContain(
      "assess honors the declared canSpend",
    );

    const silent = syntheticJudgeAdapter();
    const scored = silent.assess as NonNullable<Adapter["assess"]>;
    const judgeWithoutUsage: Adapter = {
      ...silent,
      assess: async (request) => {
        const { usage: _usage, ...rest } = await scored(request);
        return rest;
      },
    };
    const results = await checkAdapter(
      judgeWithoutUsage,
      { ...referenceFixtures, assess: { evaluator: { id: "synthetic-judge" } } },
      { only: [...ASSESS_CHECK_NAMES] },
    );
    expect(failures(results)).toContain("assess honors the declared canSpend");
  });
});

// An adapter that declares `run` is held to the run checks, and one that does not has none of them.
describe("the run checks", () => {
  const referenceRun = referenceAdapter.run as NonNullable<Adapter["run"]>;
  const only = [...RUN_CHECK_NAMES];
  const withRun = (
    run: NonNullable<Adapter["run"]>,
    declaration = referenceAdapter.capabilities.operations.run,
  ): Adapter => ({
    ...referenceAdapter,
    capabilities: {
      ...referenceAdapter.capabilities,
      operations: {
        ...referenceAdapter.capabilities.operations,
        ...(declaration === undefined ? {} : { run: declaration }),
      },
    },
    run,
  });
  const withoutRun = (): Adapter => {
    const { run: _run, ...rest } = referenceAdapter;
    const { run: _declared, ...operations } = rest.capabilities.operations;
    return { ...rest, capabilities: { ...rest.capabilities, operations } };
  };

  test("the reference passes all four, and an adapter with no run has none of them", async () => {
    const results = await checkAdapter(referenceAdapter, referenceFixtures, { only });
    expect(results.map((r) => r.name)).toEqual([...RUN_CHECK_NAMES]);
    expect(failures(results)).toEqual([]);
    const without = await checkAdapter(withoutRun(), referenceFixtures);
    expect(without.map((r) => r.name)).toEqual([...CHECK_NAMES, ...ASSESS_CHECK_NAMES]);
    // The synthetic judge only scores.
    expect(
      (await checkAdapter(syntheticJudgeAdapter(), referenceFixtures, { only })).map((r) => r.name),
    ).toEqual([]);
  });

  test("reports that the fixtures name no suite to run", async () => {
    const { run: _run, ...without } = referenceFixtures;
    const problems = (await checkAdapter(referenceAdapter, without, { only })).flatMap((r) => r.problems);
    expect(problems.join("\n")).toContain("fixtures.run");
  });

  test("catches a mock request that made a live call", async () => {
    const lying = withRun(async (request) => {
      // The runner ignores the mode and writes a live run, the way a runner that spent would.
      return request.mode === "mock"
        ? referenceRun({ ...request, mode: "live", capUsd: 1 })
        : referenceRun(request);
    });
    expect(failures(await checkAdapter(lying, referenceFixtures, { only }))).toEqual([
      "a mock run completes and its output imports as a direct import would",
    ]);
  });

  test("catches a mock run that reports a cost or a live origin it could not have", async () => {
    const billing = withRun(async (request) => ({
      ...(await referenceRun(request)),
      usage: { calls: 1, cost: { basis: "billed", usd: 0.5 } },
    }));
    const failed = (await checkAdapter(billing, referenceFixtures, { only })).flatMap((r) => r.problems);
    expect(failed.join("\n")).toContain("bills nothing");
  });

  test("catches a mock run that does not complete, and one that reports nothing to import", async () => {
    const stopped = withRun((request) => referenceRun({ ...request, options: { stopAfter: 1 } }));
    expect(
      (await checkAdapter(stopped, referenceFixtures, { only })).flatMap((r) => r.problems).join("\n"),
    ).toContain("ended interrupted");
    const empty = withRun(async (request) => ({ ...(await referenceRun(request)), locations: [] }));
    expect(
      (await checkAdapter(empty, referenceFixtures, { only })).flatMap((r) => r.problems).join("\n"),
    ).toContain("must report where its native files are");
  });

  test("catches files whose import is not the same evidence the second time", async () => {
    const clocked: Adapter = {
      ...referenceAdapter,
      import: async (request) => {
        const output = await referenceAdapter.import(request);
        return {
          ...output,
          records: output.records.map((record) =>
            record.kind === "run"
              ? { ...record, warnings: [{ code: "imported", message: `imported at ${request.importedAt}` }] }
              : record,
          ),
        };
      },
    };
    expect(failures(await checkAdapter(clocked, referenceFixtures, { only }))).toEqual([
      "a mock run completes and its output imports as a direct import would",
    ]);
  });

  test("catches a replay with nothing to replay from that is run instead of refused, or refused another way", async () => {
    const lenient = withRun((request) =>
      request.mode === "replay" ? referenceRun({ ...request, mode: "mock" }) : referenceRun(request),
    );
    expect(failures(await checkAdapter(lenient, referenceFixtures, { only }))).toEqual([
      "a replay request with nothing to replay from is refused",
    ]);
    const clumsy = withRun(async (request) => {
      if (request.mode === "replay") throw new Error("boom");
      return referenceRun(request);
    });
    const problems = (await checkAdapter(clumsy, referenceFixtures, { only })).flatMap((r) => r.problems);
    expect(problems.join("\n")).toContain("not with a RunRefusedError");
  });

  test("a declaration that cannot be gated is caught: it can spend but offers no live mode", async () => {
    const mockOnlyOrigins: Adapter = {
      ...referenceAdapter,
      capabilities: { ...referenceAdapter.capabilities, origins: ["mock"] },
    };
    const results = await checkAdapter(mockOnlyOrigins, referenceFixtures, { only });
    expect(failures(results)).toContain("run is declared consistently");
    expect(failures(results)).toContain(
      "a live request is refused before the runner is called unless it is authorized, capped, and supported",
    );
  });

  test("a runner that cannot hold the project's cap is declared so, and the gate then refuses an authorized, capped live request", async () => {
    const uncapped = withRun(referenceRun, { canSpend: true, spendControl: "unsupported" });
    expect(failures(await checkAdapter(uncapped, referenceFixtures, { only }))).toEqual([]);
  });

  test("a mock-only runner passes without any live mode", async () => {
    const mockOnly = withRun(
      async (request) => {
        const { usage: _usage, ...output } = await referenceRun(request);
        return output;
      },
      { canSpend: false },
    );
    expect(failures(await checkAdapter(mockOnly, referenceFixtures, { only }))).toEqual([]);
  });
});
