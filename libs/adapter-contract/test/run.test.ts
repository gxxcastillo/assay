import { describe, expect, test } from "bun:test";
import { missing } from "@assay/records";
import {
  CONTRACT_VERSION,
  InvalidAdapterError,
  RunRefusedError,
  adapterProblems,
  defineAdapter,
  evaluateDispatch,
  isRunMode,
  isRunRefused,
  offeredRunModes,
  parseRunOutput,
  runDispatchDecision,
} from "../src/index";
import type { Adapter, RunDeclaration, RunOutput } from "../src/index";

const adapter = (
  run: RunDeclaration | undefined,
  options: { method?: boolean; origins?: Adapter["capabilities"]["origins"] } = {},
): Adapter => ({
  name: "demo-adapter",
  version: "1.0.0",
  contractVersion: CONTRACT_VERSION,
  system: "demo-framework",
  sourceVersions: ["1"],
  capabilities: {
    operations: { import: { canSpend: false }, ...(run === undefined ? {} : { run }) },
    origins: options.origins ?? ["live", "mock", "replay"],
    capture: "incremental",
    scenarioDigestCovers: missing("not said"),
  },
  metrics: [],
  import: async () => ({ sourceVersion: "1", records: [] }),
  ...((options.method ?? run !== undefined)
    ? {
        run: async (): Promise<RunOutput> => ({
          outcome: "completed",
          locations: ["/runs/r"],
          summary: null,
          warnings: [],
        }),
      }
    : {}),
});

describe("declaring run", () => {
  test("an import-only adapter is unchanged", () => {
    const declared = adapter(undefined);
    expect(defineAdapter(declared)).toBe(declared);
  });

  test("a run that cannot spend needs only canSpend", () => {
    expect(adapterProblems(adapter({ canSpend: false }))).toEqual([]);
  });

  test("is present if and only if it is declared, in both directions", () => {
    expect(adapterProblems(adapter({ canSpend: false }, { method: false })).join("\n")).toContain(
      "run must be a function",
    );
    expect(adapterProblems(adapter(undefined, { method: true })).join("\n")).toContain("not declared");
    expect(() => defineAdapter(adapter(undefined, { method: true }))).toThrow(InvalidAdapterError);
  });

  test("a run that can spend must say whether it honors the project's spend control", () => {
    expect(adapterProblems(adapter({ canSpend: true })).join("\n")).toContain("spendControl");
    expect(adapterProblems(adapter({ canSpend: true, spendControl: "supported" }))).toEqual([]);
    expect(adapterProblems(adapter({ canSpend: true, spendControl: "unsupported" }))).toEqual([]);
  });

  test("a hosted destination must be named", () => {
    expect(
      adapterProblems(adapter({ canSpend: false, destination: { kind: "hosted", name: " " } })).join("\n"),
    ).toContain("must name the destination");
  });

  test("a run that can spend needs the live origin, and a run offers at least one mode", () => {
    expect(
      adapterProblems(adapter({ canSpend: true, spendControl: "supported" }, { origins: ["mock"] })).join(
        "\n",
      ),
    ).toContain("origins must include live");
    expect(adapterProblems(adapter({ canSpend: false }, { origins: ["live"] })).join("\n")).toContain(
      "offers no mode",
    );
  });
});

describe("the modes a run offers", () => {
  test("mock and replay follow the declared origins; live needs canSpend as well", () => {
    expect(offeredRunModes(adapter(undefined))).toEqual([]);
    expect(offeredRunModes(adapter({ canSpend: false }))).toEqual(["mock", "replay"]);
    expect(offeredRunModes(adapter({ canSpend: false }, { origins: ["live", "mock"] }))).toEqual(["mock"]);
    expect(offeredRunModes(adapter({ canSpend: true, spendControl: "supported" }))).toEqual([
      "mock",
      "replay",
      "live",
    ]);
    expect(
      offeredRunModes(adapter({ canSpend: true, spendControl: "supported" }, { origins: ["mock", "live"] })),
    ).toEqual(["mock", "live"]);
  });

  test("recognises the three modes and nothing else", () => {
    expect(["mock", "replay", "live"].every(isRunMode)).toBe(true);
    expect(["dry-run", "", 3, undefined].some(isRunMode)).toBe(false);
  });
});

describe("the dispatch decision for a run", () => {
  const allowed = { allowed: true } as const;
  const spending: RunDeclaration = { canSpend: true, spendControl: "supported" };
  const checks = (decision: ReturnType<typeof runDispatchDecision>) =>
    decision.allowed ? [] : decision.refusals.map((r) => r.check);

  test("a mock or replay request is judged as one that cannot spend, whatever else was given", () => {
    for (const mode of ["mock", "replay"] as const) {
      expect(runDispatchDecision({ declaration: spending, mode, permission: allowed })).toEqual({
        allowed: true,
      });
      expect(
        runDispatchDecision({
          declaration: { canSpend: true, spendControl: "unsupported" },
          mode,
          permission: allowed,
          spend: { authorized: true, capUsd: 3 },
        }),
      ).toEqual({ allowed: true });
    }
  });

  test("a live request needs authorization, a positive cap, and a supported control, and every missing one is reported together", () => {
    expect(checks(runDispatchDecision({ declaration: spending, mode: "live", permission: allowed }))).toEqual(
      ["spend_authorization", "spend_cap"],
    );
    expect(
      checks(
        runDispatchDecision({
          declaration: { canSpend: true, spendControl: "unsupported" },
          mode: "live",
          permission: { allowed: false, reason: "restricted" },
        }),
      ),
    ).toEqual(["permission", "spend_authorization", "spend_cap", "spend_control"]);
    expect(
      checks(
        runDispatchDecision({
          declaration: spending,
          mode: "live",
          permission: allowed,
          spend: { authorized: true },
        }),
      ),
    ).toEqual(["spend_cap"]);
    for (const capUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        checks(
          runDispatchDecision({
            declaration: spending,
            mode: "live",
            permission: allowed,
            spend: { authorized: true, capUsd },
          }),
        ),
      ).toEqual(["spend_cap"]);
    }
    // A cap alone authorizes nothing.
    expect(
      checks(
        runDispatchDecision({
          declaration: spending,
          mode: "live",
          permission: allowed,
          spend: { authorized: false, capUsd: 2 },
        }),
      ),
    ).toEqual(["spend_authorization"]);
    expect(
      runDispatchDecision({
        declaration: spending,
        mode: "live",
        permission: allowed,
        spend: { authorized: true, capUsd: 2 },
      }),
    ).toEqual({ allowed: true });
  });

  test("a hosted destination needs the project's opt-in", () => {
    const hosted: RunDeclaration = { canSpend: false, destination: { kind: "hosted", name: "cloud-runner" } };
    expect(checks(runDispatchDecision({ declaration: hosted, mode: "mock", permission: allowed }))).toEqual([
      "destination_opt_in",
    ]);
    expect(
      runDispatchDecision({
        declaration: hosted,
        mode: "mock",
        permission: allowed,
        optedInDestinations: ["cloud-runner"],
      }),
    ).toEqual({ allowed: true });
  });

  test("the cap is a gate input only when the caller asks for it, so a reassessment is unchanged", () => {
    expect(
      evaluateDispatch({
        operation: "rescore",
        permission: allowed,
        destination: { kind: "local" },
        canSpend: true,
        spend: { authorized: true, projectControl: "supported" },
      }),
    ).toEqual({ allowed: true });
  });
});

describe("checking what run returned", () => {
  const spending: RunDeclaration = { canSpend: true, spendControl: "supported" };
  const free: RunDeclaration = { canSpend: false };
  const completed = (more: Partial<RunOutput> = {}): RunOutput => ({
    outcome: "completed",
    locations: ["/runs/a"],
    summary: { runId: "a" },
    warnings: [],
    ...more,
  });
  const problems = (
    output: unknown,
    options: {
      mode?: "mock" | "replay" | "live";
      capUsd?: number;
      declaration?: RunDeclaration;
      capture?: "incremental" | "end_of_run";
    } = {},
  ): readonly string[] => {
    const parsed = parseRunOutput(
      { mode: options.mode ?? "mock", ...(options.capUsd === undefined ? {} : { capUsd: options.capUsd }) },
      options.declaration ?? free,
      options.capture ?? "incremental",
      output,
    );
    return parsed.ok ? [] : parsed.problems;
  };

  test("accepts a completed run and imports every location it reports", () => {
    const parsed = parseRunOutput(
      { mode: "mock" },
      free,
      "end_of_run",
      completed({ locations: ["/a", "/b"] }),
    );
    expect(parsed.ok && parsed.importable).toEqual(["/a", "/b"]);
    expect(parsed.ok && parsed.outcome).toBe("completed");
  });

  test("a completed run says where its files are", () => {
    expect(problems(completed({ locations: [] })).join("\n")).toContain("completed run must report where");
  });

  test("an interrupted or failed run says why", () => {
    expect(problems({ ...completed(), outcome: "interrupted" }).join("\n")).toContain("must say why");
    expect(problems({ ...completed(), outcome: "failed", reason: "the runner crashed" })).toEqual([]);
    expect(problems({ ...completed(), outcome: "exploded" }).join("\n")).toContain("outcome must be one of");
  });

  test("an unfinished run keeps what an incremental runner reported and nothing from an end-of-run runner", () => {
    const interrupted = { ...completed(), outcome: "interrupted", reason: "halted", locations: ["/partial"] };
    const incremental = parseRunOutput({ mode: "mock" }, free, "incremental", interrupted);
    expect(incremental.ok && incremental.importable).toEqual(["/partial"]);
    const endOfRun = parseRunOutput({ mode: "mock" }, free, "end_of_run", interrupted);
    expect(endOfRun.ok && endOfRun.importable).toEqual([]);
    expect(endOfRun.ok && endOfRun.notes.join(" ")).toContain("captures only at the end of a completed run");
    const none = parseRunOutput({ mode: "mock" }, free, "end_of_run", { ...interrupted, locations: [] });
    expect(none.ok && none.notes).toEqual([]);
  });

  test("locations, summary and warnings are well formed", () => {
    expect(problems(completed({ locations: ["/a", "/a"] })).join("\n")).toContain("reported twice");
    expect(problems(completed({ locations: ["/a", " "] })).join("\n")).toContain("non-blank");
    expect(problems({ ...completed(), locations: "/a" }).join("\n")).toContain("locations must be a list");
    expect(problems({ ...completed(), summary: { x: undefined, y: () => 1 } }).join("\n")).toContain(
      "plain JSON",
    );
    expect(problems({ ...completed(), warnings: [""] }).join("\n")).toContain("warnings");
    expect(problems("done").join("\n")).toContain("must return an object");
  });

  test("usage is present if and only if the adapter can spend, and is valid", () => {
    const usage = { calls: 2, cost: { basis: "not_billed" as const } };
    expect(problems(completed(), { declaration: spending }).join("\n")).toContain("must report its usage");
    expect(problems(completed({ usage }), { declaration: spending })).toEqual([]);
    expect(problems(completed({ usage }), { declaration: free }).join("\n")).toContain("cannot spend");
    expect(
      problems(completed({ usage: { calls: -1, cost: { basis: "not_billed" } } }), {
        declaration: spending,
      }).join("\n"),
    ).toContain("usage");
  });

  test("a mock or replay run bills nothing, and an unknown cost is never taken for zero", () => {
    expect(
      problems(completed({ usage: { calls: 1, cost: { basis: "billed", usd: 0.01 } } }), {
        declaration: spending,
        mode: "replay",
      }).join("\n"),
    ).toContain("bills nothing");
    expect(
      problems(completed({ usage: { calls: 1, cost: { basis: "unknown", reason: "no outcome" } } }), {
        declaration: spending,
        mode: "mock",
      }).join("\n"),
    ).toContain("bills nothing");
    expect(
      problems(
        completed({ usage: { calls: 1, cost: { basis: "unknown", reason: "outcome never recorded" } } }),
        {
          declaration: spending,
          mode: "live",
          capUsd: 2,
        },
      ),
    ).toEqual([]);
  });

  test("cost over the cap is noted, not hidden", () => {
    const parsed = parseRunOutput(
      { mode: "live", capUsd: 1 },
      spending,
      "incremental",
      completed({ usage: { calls: 3, cost: { basis: "billed", usd: 1.5 } } }),
    );
    expect(parsed.ok && parsed.notes.join(" ")).toContain("over the cap of $1");
  });
});

describe("a refusal by the adapter", () => {
  test("is recognised by name as well as by class", () => {
    expect(isRunRefused(new RunRefusedError("no such suite"))).toBe(true);
    const foreign = new Error("x");
    foreign.name = "RunRefusedError";
    expect(isRunRefused(foreign)).toBe(true);
    expect(isRunRefused(new Error("x"))).toBe(false);
    expect(new RunRefusedError("no such suite").reason).toBe("no such suite");
  });
});
