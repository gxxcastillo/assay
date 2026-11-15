import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ProjectListing, RunReport } from "@assay/inspect";
import { alterSource, writeFrameworkRun } from "@assay/testing";
import { RUN_MODULE, downgradeStore, storeVersion, useCli } from "./support/harness";
import { hangingRunner, importHook } from "./support/run-adapter";
import type { RunVariant } from "./support/run-adapter";
import type { TestProject } from "./support/harness";

// What a person sees from `assay run`, driven through the CLI against a real project directory,
// configuration, and store in a temp directory. The runner is the reference adapter's synthetic one:
// it writes invented files in the reference format and calls no model and no network. The variants of
// the adapter (a runner that cannot hold the spend cap, one that captures only at the end of a run,
// one that crashes, ...) are other adapter modules the configuration names, the way a project names its own.

const cli = useCli();

const SMALL = JSON.stringify({ arms: ["A0-base"], scenarios: 2, repetitions: 2 });

const withVariant = (project: TestProject, variant: RunVariant): void =>
  project.writeConfig({ adapter: { module: RUN_MODULE, export: "createAdapter", options: { variant } } });

const runArgs = (project: TestProject, ...rest: string[]) => [
  "run",
  "answers",
  "--output",
  project.runs,
  "--options",
  SMALL,
  ...rest,
];

const live = ["--mode", "live", "--authorize-spend", "--spend-cap", "1"];

interface RunJson {
  readonly outcome: "completed" | "interrupted" | "failed";
  readonly reason: string | null;
  readonly mode: string;
  readonly status: "stored" | "already_present" | "conflicts" | "nothing_preserved";
  readonly preservation: {
    readonly preserved: boolean;
    readonly imported: string[];
    readonly statement: string;
  };
  readonly runs: {
    readonly key: { readonly runId: string };
    readonly location: string;
    readonly origin: string;
    readonly outcomes: { readonly completed: number; readonly interrupted: number; readonly failed: number };
    readonly calls: { readonly byStatus: { readonly unknown: number }; readonly billedUsd: number };
    readonly lineage: { readonly derived: number; readonly independent: number };
    readonly failures: readonly { readonly outcome: string; readonly callsWithoutOutcome: number }[];
  }[];
  readonly operation: {
    readonly name: string;
    readonly mode: string;
    readonly spend: { readonly state: string; readonly capUsd?: number };
    readonly replayFrom?: string[];
  };
  readonly usage: {
    readonly calls: number;
    readonly cost: { readonly basis: string; readonly usd?: number };
  } | null;
  readonly warnings: string[];
  readonly records: {
    readonly stored: number;
    readonly unchanged: number;
    readonly conflicts: number;
  } | null;
}

interface ErrorJson {
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly hint: string | null;
    readonly usage?: { readonly cost: { readonly basis: string; readonly usd?: number } };
    readonly spendUnknown?: boolean;
  };
}

const listing = async (project: TestProject): Promise<ProjectListing> =>
  (await project.cli(["list", "--json"])).json<ProjectListing>();

describe("a mock run", () => {
  test("completes, lands in history, and says what was run, preserved, and spent", async () => {
    const project = cli.create();
    const result = await project.cli(runArgs(project, "--mode", "mock", "--run-id", "m-1"));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const text = result.stdout;
    expect(text).toContain("ran suite answers (mock): completed");
    expect(text).toContain(`store ${project.storePath}`);
    expect(text).toContain("through adapter reference");
    expect(text).toContain(
      "preserved: the runner's native files (1 location) were imported into the history",
    );
    expect(text).toContain("history: newly stored");
    expect(text).toContain("delegated  mock run through the adapter; the runner reports it completed");
    expect(text).toContain("spend not required");
    expect(text).toContain("cost: not billed");
    expect(text).toContain("COMPLETED  4 trials, 4 saved outputs");
    expect(text).toContain("KNOWN ERRORS  (0)");
    expect(text).toContain("assay show m-1");

    const after = await listing(project);
    expect(after.runs.map((r) => r.key.runId)).toEqual(["m-1"]);
  });

  test("shows the delegated attempt on the stored run, and a later direct import is a no-op", async () => {
    const project = cli.create();
    const first = (
      await project.cli(runArgs(project, "--mode", "mock", "--run-id", "m-1", "--json"))
    ).json<RunJson>();
    const location = first.runs[0]?.location as string;
    const before = (await listing(project)).counts;

    const shown = (await project.cli(["show", "m-1"])).stdout;
    expect(shown).toContain("delegated  mock run through the adapter; the runner reports it completed");
    expect(shown).toContain("usage 4 calls");

    const imported = await project.cli(["import", location]);
    expect(imported.code).toBe(0);
    expect(imported.stdout).toContain("nothing new");
    expect((await listing(project)).counts).toEqual(before);
    // The run is not recorded as delegated twice, nor as imported by a later direct import.
    expect((await project.cli(["show", "m-1"])).stdout).toContain("delegated  mock run");
  });

  test("--json is the structured result, with the attempt the store holds", async () => {
    const project = cli.create();
    const result = await project.cli(runArgs(project, "--mode", "mock", "--run-id", "m-1", "--json"));
    expect(result.code).toBe(0);
    const json = result.json<RunJson>();
    expect(json).toMatchObject({
      outcome: "completed",
      mode: "mock",
      status: "stored",
      preservation: { preserved: true },
      operation: { name: "run", mode: "mock", spend: { state: "not_required" } },
      usage: { calls: 4, cost: { basis: "not_billed" } },
    });
    expect(json.runs[0]).toMatchObject({ origin: "mock", lineage: { derived: 0, independent: 4 } });
    expect(json.records?.conflicts).toBe(0);
  });

  test("the options for the command may come before or after the suite, and --config goes after the command", async () => {
    const project = cli.create();
    const result = await project.cli([
      "run",
      "--mode",
      "mock",
      "--config",
      project.configPath,
      "--output",
      project.runs,
      "--options",
      SMALL,
      "answers",
    ]);
    expect(result.code).toBe(0);
  });

  test("a mock run given spend flags does not use them, and says so", async () => {
    const project = cli.create();
    const result = await project.cli(
      runArgs(project, "--mode", "mock", "--authorize-spend", "--spend-cap", "5"),
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("WARNING:");
    expect(result.stdout).toContain("spend not required");
  });
});

describe("refusals", () => {
  test("a live run with no authorization and no cap is refused with both reasons, runs nothing, and leaves no store", async () => {
    const project = cli.create();
    const result = await project.cli(runArgs(project, "--mode", "live"));
    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("run refused, 2 reasons:");
    expect(result.stderr).toContain("spend_authorization:");
    expect(result.stderr).toContain("spend_cap:");
    expect(result.stderr).toContain("--authorize-spend and --spend-cap <usd> together");
    expect(result.stderr).toContain("nothing was run or stored");
    expect(readdirSync(project.runs)).toEqual([]);
    expect(existsSync(project.storePath)).toBe(false);
  });

  test("an adapter that cannot hold the cap is refused on that ground too, with every reason together", async () => {
    const project = cli.create();
    withVariant(project, "unsupported-control");
    const result = await project.cli(runArgs(project, "--mode", "live"));
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("run refused, 3 reasons:");
    for (const check of ["spend_authorization", "spend_cap", "spend_control"]) {
      expect(result.stderr).toContain(`${check}:`);
    }
    // Even fully authorized and capped, it cannot be run: the cap would not be held.
    const authorized = await project.cli(runArgs(project, ...live));
    expect(authorized.code).toBe(10);
    expect(authorized.stderr).toContain("spend_control:");
    expect(authorized.stderr).not.toContain("spend_authorization:");
    expect(readdirSync(project.runs)).toEqual([]);
  });

  test("a cap alone does not authorize, and authorization alone is not a cap", async () => {
    const project = cli.create();
    const capOnly = await project.cli(runArgs(project, "--mode", "live", "--spend-cap", "1"));
    expect(capOnly.code).toBe(10);
    expect(capOnly.stderr).toContain("spend_authorization:");
    expect(capOnly.stderr).not.toContain("spend_cap:");
    const authorizedOnly = await project.cli(runArgs(project, "--mode", "live", "--authorize-spend"));
    expect(authorizedOnly.code).toBe(10);
    expect(authorizedOnly.stderr).toContain("spend_cap:");
    expect(readdirSync(project.runs)).toEqual([]);
  });

  test("an adapter that cannot spend offers no live mode", async () => {
    const project = cli.create();
    withVariant(project, "mock-only");
    const result = await project.cli(runArgs(project, ...live));
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("does not offer live runs (it offers mock, replay)");
    const mock = await project.cli(runArgs(project, "--mode", "mock"));
    expect(mock.code).toBe(0);
    expect(mock.stdout).toContain("usage: none reported (this adapter does not spend)");
  });

  test("a restricted project is refused before the adapter is loaded or anything is run", async () => {
    const project = cli.create();
    expect((await project.cli(runArgs(project, "--mode", "mock", "--run-id", "m-1"))).code).toBe(0);
    expect((await project.cli(["restrict", "--reason", "held for a privacy review"])).code).toBe(0);
    project.writeConfig({ adapter: { module: join(project.dir, "not-there.ts") } });
    const result = await project.cli(runArgs(project, "--mode", "mock", "--run-id", "m-2"));
    expect(result.code).toBe(6);
    expect(result.stderr).toContain("held for a privacy review");
    expect(readdirSync(project.runs)).toEqual(["m-1"]);
  });

  test("the adapter's own refusal is a refusal, and nothing is stored, not even an empty store", async () => {
    const project = cli.create();
    withVariant(project, "refuses");
    const result = await project.cli(runArgs(project, "--mode", "mock"));
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("this suite is frozen for the release");
    expect(result.stderr).toContain("nothing was run or stored");
    expect(existsSync(project.storePath)).toBe(false);
    expect((await listing(project)).counts.source.identities).toBe(0);
  });

  test("an adapter that refuses a suite it does not know leaves no store file, and exits 10", async () => {
    const project = cli.create();
    // The reference runner refuses a run with no place to write: the adapter's own refusal, before anything is run.
    const result = await project.cli(["run", "nosuchsuite", "--mode", "mock"]);
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("run refused by the adapter");
    expect(existsSync(project.storePath)).toBe(false);
  });

  test("a runner that crashes leaves no store file either, but an existing store is left as it was", async () => {
    const project = cli.create();
    withVariant(project, "throws");
    expect((await project.cli(runArgs(project, "--mode", "mock"))).code).toBe(4);
    expect(existsSync(project.storePath)).toBe(false);

    withVariant(project, "refuses");
    const plain = writeFrameworkRun(project.runs, { runId: "plain" });
    expect((await project.cli(["import", plain.location])).code).toBe(0);
    const before = (await listing(project)).counts;
    expect((await project.cli(runArgs(project, "--mode", "mock"))).code).toBe(10);
    expect(existsSync(project.storePath)).toBe(true);
    expect((await listing(project)).counts).toEqual(before);
  });

  test("an older store is upgraded by a run that stores something, and left as it was by one that is refused or stores nothing", async () => {
    const project = cli.create();
    const plain = writeFrameworkRun(project.runs, { runId: "plain" });
    expect((await project.cli(["import", plain.location])).code).toBe(0);
    downgradeStore(project.storePath);
    const bytes = readFileSync(project.storePath);
    const untouched = (): boolean => readFileSync(project.storePath).equals(bytes);

    // Refused by the adapter, by a crash, by missing options, and by a run that preserved nothing.
    withVariant(project, "refuses");
    expect((await project.cli(runArgs(project, "--mode", "mock"))).code).toBe(10);
    withVariant(project, "throws");
    expect((await project.cli(runArgs(project, "--mode", "mock"))).code).toBe(4);
    expect((await project.cli(["run", "answers"])).code).toBe(2);
    withVariant(project, "end-of-run");
    const nothing = await project.cli([
      "run",
      "answers",
      "--output",
      project.runs,
      ...live,
      "--run-id",
      "np-1",
      "--options",
      JSON.stringify({ arms: ["A0-base"], scenarios: 2, repetitions: 2, stopAfter: 1 }),
      "--json",
    ]);
    expect(nothing.json<RunJson>().status).toBe("nothing_preserved");
    expect(storeVersion(project.storePath)).toBe(1);
    expect(untouched()).toBe(true);

    // A restricted project is refused with exit 6 from the file as it is.
    project.writeConfig();
    expect((await project.cli(["restrict", "--reason", "held for a privacy review"])).code).toBe(0);
    downgradeStore(project.storePath);
    const restricted = readFileSync(project.storePath);
    const blocked = await project.cli(runArgs(project, "--mode", "mock", "--run-id", "m-1"));
    expect(blocked.code).toBe(6);
    expect(blocked.stderr).toContain("held for a privacy review");
    expect(storeVersion(project.storePath)).toBe(1);
    expect(readFileSync(project.storePath).equals(restricted)).toBe(true);

    // A run that stores something upgrades it in place, and the earlier history is kept.
    expect((await project.cli(["unrestrict"])).code).toBe(0);
    downgradeStore(project.storePath);
    const stored = await project.cli(runArgs(project, "--mode", "mock", "--run-id", "m-1"));
    expect(stored.stderr).toBe("");
    expect(stored.code).toBe(0);
    expect(storeVersion(project.storePath)).toBe(2);
    expect((await listing(project)).runs.map((r) => r.key.runId).sort()).toEqual(["m-1", "plain"]);
  });

  test("a run that preserved nothing creates no store either", async () => {
    const project = cli.create();
    withVariant(project, "end-of-run");
    const result = await project.cli([
      "run",
      "answers",
      "--output",
      project.runs,
      ...live,
      "--run-id",
      "np-1",
      "--options",
      JSON.stringify({ arms: ["A0-base"], scenarios: 2, repetitions: 2, stopAfter: 1 }),
      "--json",
    ]);
    expect(result.code).toBe(11);
    expect(result.json<RunJson>().status).toBe("nothing_preserved");
    expect(existsSync(project.storePath)).toBe(false);
  });

  test("the spend cap of a run is --spend-cap, as for rescore; --cap-usd is not an option", async () => {
    const project = cli.create();
    const old = await project.cli(runArgs(project, "--mode", "live", "--authorize-spend", "--cap-usd", "1"));
    expect(old.code).toBe(2);
    expect(old.stderr).toContain("cap-usd");
    const help = (await project.cli(["--help"])).stdout;
    expect(help).not.toContain("cap-usd");
    expect(help).toContain("--spend-cap <usd>");
    expect((await project.cli(runArgs(project, ...live))).code).toBe(0);
  });
});

describe("a malformed command", () => {
  test.each([
    ["no mode", ["run", "answers"], "run needs a mode"],
    ["an unknown mode", ["run", "answers", "--mode", "turbo"], "turbo"],
    [
      "a cap that is not an amount",
      ["run", "answers", "--mode", "live", "--spend-cap", "lots"],
      "--spend-cap takes an amount",
    ],
    [
      "a cap of zero",
      ["run", "answers", "--mode", "live", "--authorize-spend", "--spend-cap", "0"],
      "above zero",
    ],
    ["a replay with nothing to replay from", ["run", "answers", "--mode", "replay"], "replay"],
    ["replay sources on a mock", ["run", "answers", "--mode", "mock", "--replay-from", "x"], "replay only"],
    [
      "options that are not JSON",
      ["run", "answers", "--mode", "mock", "--options", "{nope"],
      "--options is not valid JSON",
    ],
    ["no suite", ["run", "--mode", "mock"], "run needs an argument"],
  ])("%s is a usage error, and nothing is created", async (_name, args, message) => {
    const project = cli.create();
    const result = await project.cli(args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(existsSync(project.storePath)).toBe(false);
    expect(readdirSync(project.runs)).toEqual([]);
  });

  test("an option another command owns is refused", async () => {
    const project = cli.create();
    const result = await project.cli(["import", project.runs, "--mode", "mock"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("import does not take --mode");
  });
});

describe("a live run", () => {
  test("authorized and capped: the cap and the usage are recorded", async () => {
    const project = cli.create();
    const result = await project.cli(runArgs(project, ...live, "--run-id", "l-1", "--json"));
    expect(result.code).toBe(0);
    const json = result.json<RunJson>();
    expect(json.usage).toEqual({ calls: 4, cost: { basis: "billed", usd: 0.05 } });
    expect(json.operation.spend).toMatchObject({ state: "authorized", capUsd: 1 });
    expect(json.runs[0]?.origin).toBe("live");
    const text = (await project.cli(["show", "l-1"])).stdout;
    expect(text).toContain("spend authorized, cap $1.0000");
  });

  test("the cap stops the runner: exit 11, what it did is kept, and its spend is reported", async () => {
    const project = cli.create();
    const result = await project.cli(
      runArgs(project, "--mode", "live", "--authorize-spend", "--spend-cap", "0.025", "--run-id", "l-cap"),
    );
    expect(result.code).toBe(11);
    expect(result.stdout).toContain("ran suite answers (live): INTERRUPTED -- the cap of $0.025 was reached");
    expect(result.stdout).toContain("usage: 2 calls");
    expect(result.stdout).toContain("cost $0.0250 billed");
    expect((await listing(project)).runs).toHaveLength(1);
  });
});

describe("an interrupted or failed run", () => {
  const stop = ["--mode", "mock", "--run-id", "i-1", "--options"];
  const options = (extra: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(SMALL), ...extra });

  test("with incremental capture keeps what the runner wrote and separates the completed from the missing", async () => {
    const project = cli.create();
    const result = await project.cli([
      "run",
      "answers",
      "--output",
      project.runs,
      ...stop,
      options({ stopAfter: 2 }),
    ]);
    expect(result.code).toBe(11);
    const text = result.stdout;
    expect(text).toContain(
      "ran suite answers (mock): INTERRUPTED -- the run was interrupted after 2 of 4 trials",
    );
    expect(text).toContain(
      "preserved: the run did not complete; what the runner captured (1 location) was imported",
    );
    expect(text).toContain("COMPLETED  2 trials");
    expect(text).toContain("KNOWN ERRORS  (2)");
    expect(text).toContain("recorded as  interrupted");
    expect((await listing(project)).runs).toHaveLength(1);
  });

  test("with end-of-run capture an unfinished run preserves nothing, and says so", async () => {
    const project = cli.create();
    withVariant(project, "end-of-run");
    const result = await project.cli([
      "run",
      "answers",
      "--output",
      project.runs,
      ...stop,
      options({ stopAfter: 2 }),
    ]);
    expect(result.code).toBe(11);
    expect(result.stdout).toContain("NOT PRESERVED: nothing was preserved");
    expect(result.stdout).toContain("history: nothing was stored");
    expect(result.stdout).toContain("files the runner left (not imported):");
    expect((await listing(project)).runs).toEqual([]);
    expect((await listing(project)).counts.source.identities).toBe(0);
    // A completed run on the same adapter is kept in full.
    const complete = await project.cli(runArgs(project, "--mode", "mock", "--run-id", "i-2"));
    expect(complete.code).toBe(0);
    expect((await listing(project)).runs).toHaveLength(1);
  });

  test("a paid call whose outcome was never recorded is reported unknown, never zero", async () => {
    const project = cli.create();
    const result = await project.cli(
      runArgs(
        project,
        ...live,
        "--run-id",
        "u-1",
        "--options",
        options({ stopAfter: 2, paidCallInFlight: true }),
        "--json",
      ),
    );
    expect(result.code).toBe(11);
    const json = result.json<RunJson>();
    expect(json.usage?.cost.basis).toBe("unknown");
    expect(json.runs[0]?.calls.byStatus.unknown).toBe(1);
    expect(json.runs[0]?.failures.some((f) => f.callsWithoutOutcome === 1)).toBe(true);
    const text = (
      await project.cli(
        runArgs(
          project,
          ...live,
          "--run-id",
          "u-2",
          "--options",
          options({ stopAfter: 2, paidCallInFlight: true }),
        ),
      )
    ).stdout;
    expect(text).toContain("COST UNKNOWN");
    expect(text).toContain("UNKNOWN  paid calls with no recorded outcome: 1");
    expect(text).toContain("whether it was billed is unknown");
    expect(text).toContain("an unknown cost is not zero");
  });

  test("a crashed runner is a failed run, exit 11, with its usage", async () => {
    const project = cli.create();
    const result = await project.cli(
      runArgs(project, ...live, "--run-id", "f-1", "--options", options({ stopAfter: 2, stopAs: "failed" })),
    );
    expect(result.code).toBe(11);
    expect(result.stdout).toContain("(live): FAILED");
    expect(result.stdout).toContain("the runner reports it failed");
  });
});

describe("a replay", () => {
  async function original(project: TestProject): Promise<string> {
    const result = await project.cli(runArgs(project, ...live, "--run-id", "orig", "--json"));
    expect(result.code).toBe(0);
    return result.json<RunJson>().runs[0]?.location as string;
  }

  test("is linked to the run it replays, and adds no repetition and no spend", async () => {
    const project = cli.create();
    const location = await original(project);
    const result = await project.cli([
      "run",
      "answers",
      "--mode",
      "replay",
      "--replay-from",
      location,
      "--output",
      project.runs,
      "--run-id",
      "rep-1",
      "--json",
    ]);
    expect(result.code).toBe(0);
    const json = result.json<RunJson>();
    expect(json.usage?.cost.basis).toBe("not_billed");
    expect(json.operation).toMatchObject({
      mode: "replay",
      spend: { state: "not_required" },
      replayFrom: [location],
    });
    expect(json.runs[0]).toMatchObject({ origin: "replay", lineage: { derived: 4, independent: 0 } });
    expect(json.runs[0]?.calls.billedUsd).toBe(0);

    const text = (
      await project.cli([
        "run",
        "answers",
        "--mode",
        "replay",
        "--replay-from",
        location,
        "--output",
        project.runs,
        "--run-id",
        "rep-2",
      ])
    ).stdout;
    expect(text).toContain(`replayed from ${location}`);
    expect(text).toContain(
      "replay a saved result and are linked to their originals: no new repetition, no new spend",
    );

    const shown = (await project.cli(["show", "rep-1", "--trials"])).stdout;
    expect(shown).toContain("origin      replay");
    expect(shown).toContain(`replayed from ${location}`);
    expect(shown).toContain("lineage: 4 trials replay or reuse a saved result");
    expect(shown).toContain("derived from ");
  });

  test("a configured source name is a location too", async () => {
    const project = cli.create();
    const location = await original(project);
    project.writeConfig({ sources: [{ name: "first", location }] });
    const result = await project.cli([
      "run",
      "answers",
      "--mode",
      "replay",
      "--replay-from",
      "first",
      "--output",
      project.runs,
      "--run-id",
      "rep-1",
    ]);
    expect(result.code).toBe(0);
  });

  test("a location the adapter cannot read is refused before anything runs", async () => {
    const project = cli.create();
    const result = await project.cli([
      "run",
      "answers",
      "--mode",
      "replay",
      "--replay-from",
      join(project.dir, "nowhere"),
      "--output",
      project.runs,
    ]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("cannot import");
    expect(readdirSync(project.runs)).toEqual([]);
  });
});

describe("a runner that misbehaves", () => {
  test("a runner that throws is the adapter's fault, exit 4, and a live run's spend is unknown", async () => {
    const project = cli.create();
    withVariant(project, "throws");
    const live_ = await project.cli(runArgs(project, ...live, "--json"));
    expect(live_.code).toBe(4);
    const error = JSON.parse(live_.stderr) as ErrorJson;
    expect(error.error.message).toContain("the runner crashed");
    expect(error.error.spendUnknown).toBe(true);
    expect(error.error.hint).toContain("UNKNOWN, not zero");
    const mock = await project.cli(runArgs(project, "--mode", "mock"));
    expect(mock.code).toBe(4);
    expect(mock.stderr).toContain("a run in this mode cannot have spent");
    expect((await listing(project)).counts.source.identities).toBe(0);
  });

  test("a live result with no usage is refused, and the spend is unknown", async () => {
    const project = cli.create();
    withVariant(project, "no-usage");
    const result = await project.cli(runArgs(project, ...live));
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("must report its usage");
    expect(result.stderr).toContain("UNKNOWN, not zero");
  });

  test("returned files that cannot be imported are not stored, and the person is told where they are", async () => {
    const project = cli.create();
    withVariant(project, "bad-files");
    const result = await project.cli(runArgs(project, ...live, "--run-id", "b-1", "--json"));
    expect(result.code).toBe(4);
    const error = JSON.parse(result.stderr) as ErrorJson & { error: { locations: string[] } };
    expect(error.error.usage?.cost).toEqual({ basis: "billed", usd: 0.05 });
    expect(error.error.locations).toHaveLength(1);
    expect(existsSync(error.error.locations[0] as string)).toBe(true);
    expect(error.error.hint).toContain("usage was incurred");
    expect((await listing(project)).counts.source.identities).toBe(0);
  });

  test("an adapter with no run has nothing to delegate to", async () => {
    const project = cli.create();
    project.writeConfig({
      adapter: {
        module: join(import.meta.dir, "support", "assess-failing-adapter.ts"),
        export: "createAdapter",
        options: { fault: "not-offered" },
      },
    });
    const result = await project.cli(runArgs(project, "--mode", "mock"));
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("does not offer run");
  });
});

describe("show on a run that was not delegated", () => {
  test("is unchanged: no delegation lines, no lineage", async () => {
    const project = cli.create();
    const built = writeFrameworkRun(project.runs, { runId: "plain" });
    expect((await project.cli(["import", built.location])).code).toBe(0);
    const shown = (await project.cli(["show", "plain"])).stdout;
    expect(shown).not.toContain("delegated");
    expect(shown).not.toContain("lineage:");
    const report = (await project.cli(["show", "plain", "--json"])).json<RunReport>();
    expect(report.source?.operation).toBeNull();
    expect(report.lineage).toEqual({ derived: 0, independent: report.outcomes.trials });
  });
});

describe("what a replay leaves behind when it fails", () => {
  const replayArgs = (project: TestProject, location: string, ...rest: string[]) => [
    "run",
    "answers",
    "--mode",
    "replay",
    "--replay-from",
    location,
    "--output",
    project.runs,
    ...rest,
  ];

  test("the adapter's refusal says the earlier runs were imported and remain, and they do", async () => {
    const project = cli.create();
    const earlier = writeFrameworkRun(project.runs, { runId: "earlier" });
    withVariant(project, "refuses");
    const result = await project.cli(replayArgs(project, earlier.location));
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("this suite is frozen for the release");
    expect(result.stderr).toContain("nothing was run");
    expect(result.stderr).toContain(
      "The earlier runs named in --replay-from were imported before the runner",
    );
    expect(result.stderr).not.toContain("nothing was run or stored");
    expect((await listing(project)).runs.map((r) => r.key.runId)).toEqual(["earlier"]);

    const again = await project.cli(replayArgs(project, earlier.location, "--json"));
    expect(again.code).toBe(10);
    const error = JSON.parse(again.stderr) as ErrorJson & {
      error: { replayImported: { location: string; stored: number; unchanged: number }[] };
    };
    expect(error.error.replayImported).toHaveLength(1);
    expect(error.error.replayImported[0]).toMatchObject({ location: earlier.location, stored: 0 });
    expect(error.error.replayImported[0]?.unchanged).toBeGreaterThan(0);
    expect(error.error.hint).toContain("were already stored; nothing was added");
  });

  test("a runner that crashes after the earlier runs were imported says so, and its own records are not stored", async () => {
    const project = cli.create();
    const earlier = writeFrameworkRun(project.runs, { runId: "earlier" });
    withVariant(project, "throws");
    const result = await project.cli(replayArgs(project, earlier.location));
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("None of the run's records were stored");
    expect(result.stderr).toContain("were imported before the runner was called and remain stored");
    expect((await listing(project)).runs.map((r) => r.key.runId)).toEqual(["earlier"]);
  });

  test("a mock or live refusal keeps saying nothing was run or stored", async () => {
    const project = cli.create();
    withVariant(project, "refuses");
    const result = await project.cli(runArgs(project, "--mode", "mock"));
    expect(result.stderr).toContain("nothing was run or stored");
    expect(result.stderr).not.toContain("--replay-from");
  });

  test("a source that conflicts with what is stored refuses the run, exit 9, and the runner is not called", async () => {
    const project = cli.create();
    const earlier = writeFrameworkRun(project.runs, { runId: "earlier" });
    expect((await project.cli(["import", earlier.location])).code).toBe(0);
    alterSource(earlier.location);
    const result = await project.cli(replayArgs(project, earlier.location, "--run-id", "rep-c"));
    expect(result.code).toBe(9);
    expect(result.stderr).toContain("differ from evidence already stored");
    expect(result.stderr).toContain("nothing was run");
    expect(result.stderr).toContain("kept beside the first-stored one");
    expect(existsSync(join(project.runs, "rep-c"))).toBe(false);
  });

  test("a source whose records are not acceptable is exit 5, and nothing is written", async () => {
    const project = cli.create();
    const result = await project.cli(replayArgs(project, join(project.dir, "nowhere")));
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("Nothing was written");
    expect(existsSync(project.storePath)).toBe(false);
  });
});

describe("an interrupt while a replay's earlier runs are being imported", () => {
  test("stops before the runner is called, says nothing was run, and exits 11", async () => {
    const project = cli.create();
    const earlier = writeFrameworkRun(project.runs, { runId: "earlier" });
    withVariant(project, "interrupts-import");
    importHook.reset();
    let fire: () => void = () => {};
    importHook.onImport = () => fire();
    const result = await project.cli(
      [
        "run",
        "answers",
        "--mode",
        "replay",
        "--replay-from",
        earlier.location,
        "--run-id",
        "rep-i",
        "--output",
        project.runs,
      ],
      {
        signals: {
          subscribe: (handler) => {
            fire = handler;
            return () => {
              fire = () => {};
            };
          },
          exit: () => {},
        },
      },
    );
    expect(result.code).toBe(11);
    expect(result.stdout).toContain("ran suite answers (replay): INTERRUPTED");
    expect(result.stdout).toContain("interrupted before the runner was called: nothing was run");
    expect(importHook.runs).toBe(0);
    expect(existsSync(join(project.runs, "rep-i"))).toBe(false);
    // The interrupt came while the source was being read, before anything was stored.
    expect(existsSync(project.storePath)).toBe(false);
  });

  test("--json says the same, as one object", async () => {
    const project = cli.create();
    const earlier = writeFrameworkRun(project.runs, { runId: "earlier" });
    withVariant(project, "interrupts-import");
    importHook.reset();
    let fire: () => void = () => {};
    importHook.onImport = () => fire();
    const result = await project.cli(
      [
        "run",
        "answers",
        "--mode",
        "replay",
        "--replay-from",
        earlier.location,
        "--output",
        project.runs,
        "--json",
      ],
      {
        signals: {
          subscribe: (handler) => {
            fire = handler;
            return () => {};
          },
          exit: () => {},
        },
      },
    );
    expect(result.code).toBe(11);
    expect(
      result.json<{ outcome: string; reason: string; runs: unknown[]; summary: unknown }>(),
    ).toMatchObject({
      outcome: "interrupted",
      reason: expect.stringContaining("nothing was run"),
      runs: [],
      summary: { ranRunner: false },
    });
    expect(importHook.runs).toBe(0);
  });
});

describe("a second interrupt", () => {
  /** A fake of the process's ^C and exit: the test fires the interrupts and reads the exit code. */
  function interrupts() {
    let handler: () => void = () => {};
    const exits: number[] = [];
    return {
      exits,
      fire: () => handler(),
      signals: {
        subscribe: (h: () => void) => {
          handler = h;
          return () => {
            handler = () => {};
          };
        },
        exit: (code: number) => {
          exits.push(code);
        },
      },
    };
  }

  async function interruptedTwice(project: TestProject, mode: string, ...rest: string[]) {
    withVariant(project, "hangs");
    hangingRunner.reset();
    const fake = interrupts();
    const done = project.cli(
      ["run", "answers", "--mode", mode, "--output", project.runs, "--options", SMALL, ...rest],
      { signals: fake.signals },
    );
    await hangingRunner.started;
    fake.fire();
    expect(fake.exits).toEqual([]);
    fake.fire();
    expect(fake.exits).toEqual([130]);
    return { fake, done };
  }

  test("a live run: says it was interrupted, that its spend is unknown, and what was stored, before exiting 130", async () => {
    const project = cli.create();
    const { fake, done } = await interruptedTwice(project, "live", "--authorize-spend", "--spend-cap", "1");
    // Nothing was stored, so no store was created: checked while the runner is still stuck, as a real
    // process would have exited by now.
    expect(existsSync(project.storePath)).toBe(false);
    hangingRunner.release();
    const result = await done;
    expect(fake.exits).toEqual([130]);
    expect(result.stderr).toContain("interrupted twice");
    expect(result.stderr).toContain("outcome: interrupted");
    expect(result.stderr).toContain("usage: not reported");
    expect(result.stderr).toContain("spend: UNKNOWN, not zero");
    expect(result.stderr).toContain("nothing was stored");
    expect(result.stderr).toContain(`under ${project.runs}`);
  });

  test("a mock run says it cannot have spent, and --json is one object with the same facts", async () => {
    const project = cli.create();
    const { done } = await interruptedTwice(project, "mock", "--json");
    hangingRunner.release();
    const result = await done;
    const envelope = JSON.parse(result.stderr.trim().split("\n")[0] as string) as {
      error: Record<string, unknown>;
    };
    expect(envelope.error).toMatchObject({
      code: 130,
      outcome: "interrupted",
      mode: "mock",
      usage: null,
      spendUnknown: false,
      storeInUse: false,
    });
    expect(String(envelope.error.message)).toContain("a mock run cannot spend");
  });

  test("closes the store it had open, and says the store was in use", async () => {
    const project = cli.create();
    // A replay imports its earlier runs before the runner starts, so the store is in use when it hangs.
    const earlier = writeFrameworkRun(project.runs, { runId: "earlier" });
    const { done } = await interruptedTwice(project, "replay", "--replay-from", earlier.location);
    // The earlier run was imported before the runner started and is readable now, while the runner is stuck.
    const { openStore } = await import("@assay/store");
    const other = openStore({ project: "demo", path: project.storePath });
    expect(other.listRuns().map((r) => r.ref.key.runId)).toEqual(["earlier"]);
    other.close();
    hangingRunner.release();
    const result = await done;
    expect(result.stderr).toContain("the store was in use");
    expect(result.stderr).toContain("--replay-from");
    // The second interrupt closed the store handle: a process that went on would find it closed (a real
    // one has exited), so the command cannot have reported a stored run.
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
  });
});
