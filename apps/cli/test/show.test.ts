import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { AssessmentDetail, ProjectListing, RunReport } from "@assay/inspect";
import {
  failedAndSkippedRun,
  importFromAdapter,
  interruptedPaidCallRun,
  legacyRun,
  mockRun,
  multiArmLiveRun,
  referenceAdapter,
  reviewedRun,
  syntheticCases,
  unknownCostRun,
  unsignedDirtyMockRun,
} from "@assay/testing";
import type { BuiltRun } from "@assay/testing";
import type { AnyRecord } from "@assay/records";
import { openStore } from "@assay/store";
import { useCli, withoutPaths } from "./support/harness";
import type { TestProject } from "./support/harness";

// What a person sees from `assay list` and `assay show` after importing synthetic sources, driven
// through the CLI against a real store in a temp directory.

const cli = useCli();

async function imported(project: TestProject, built: { location: string }): Promise<void> {
  const result = await project.cli(["import", built.location]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
}

const show = async (project: TestProject, what: string, ...flags: string[]): Promise<RunReport> => {
  const result = await project.cli(["show", what, "--json", ...flags]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result.json<RunReport>();
};

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

describe("arms of one run", () => {
  test("are separately selectable, and every trial keeps its run, arm, scenario, and repetition", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);

    const all = await show(project, built.runId, "--trials");
    expect(all.arms.map((a) => [a.armId, a.outcomes.trials, a.selected])).toEqual([
      ["A0-base", 10, true],
      ["A1-terse", 10, true],
      ["A2-verbose", 10, true],
    ]);
    expect(all.outcomes.trials).toBe(30);

    for (const armId of built.arms) {
      const one = await show(project, built.runId, "--arm", armId);
      expect(one.selection).toEqual({ armId });
      expect(one.outcomes.trials).toBe(10);
      expect(one.arms.filter((a) => a.selected).map((a) => a.armId)).toEqual([armId]);
      expect(one.assessments.map((a) => a.armId)).toEqual([armId]);
      expect(one.calls.calls).toBe(10);

      const trials = (await show(project, built.runId, "--arm", armId, "--trials")).trials;
      expect(trials.map((t) => t.key)).toEqual(
        built.trials.filter((t) => t.key.armId === armId).map((t) => t.observation),
      );
    }

    const text = await project.cli(["show", built.runId, "--arm", "A1-terse", "--trials"]);
    expect(text.stdout).toContain("-- arm A1-terse only");
    expect(text.stdout).toContain("A1-terse / sc-02 / 1: completed");
    expect(text.stdout).not.toContain("A0-base / sc-01");
  });

  test("refuse an arm the run does not have, naming the ones it has", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const result = await project.cli(["show", built.runId, "--arm", "A9"]);
    expect(result.code).toBe(8);
    expect(result.stderr).toContain('no arm "A9"');
    expect(result.stderr).toContain('"A0-base", "A1-terse", "A2-verbose"');
    expect(result.stdout).toBe("");
  });

  test("the list shows each arm of each run with its trial count and origin", async () => {
    const project = cli.create();
    await imported(project, multiArmLiveRun(project.runs));
    const listing = (await project.cli(["list", "--json"])).json<ProjectListing>();
    expect(listing.runs).toHaveLength(1);
    expect(listing.runs[0]?.arms).toEqual([
      { armId: "A0-base", trials: 10, origin: "live" },
      { armId: "A1-terse", trials: 10, origin: "live" },
      { armId: "A2-verbose", trials: 10, origin: "live" },
    ]);
  });
});

describe("provenance", () => {
  test("configuration, source state, dataset, failures, and artifacts are visible", async () => {
    const project = cli.create();
    const built = failedAndSkippedRun(project.runs);
    await imported(project, built);

    const report = await show(project, built.runId);
    expect(report.configuration).toEqual({
      state: "known",
      value: { mode: "live", repetitions: 1, capUsd: 2 },
    });
    expect(report.sourceState).toEqual({
      commit: { state: "known", value: "a1b2c3d" },
      dirty: { state: "known", value: false },
      changedPaths: { state: "known", value: [] },
    });
    expect(report.dataset).toEqual({ state: "known", value: { id: "synthetic-set-v1" } });
    expect(report.failures.map((f) => [f.outcome, f.error])).toEqual([
      ["failed", "model refused the request"],
      ["skipped", null],
    ]);
    expect(report.artifacts.total).toBe(4);

    const text = (await project.cli(["show", built.runId])).stdout;
    expect(text).toContain("commit a1b2c3d; working tree clean; changed paths none");
    expect(text).toContain("dataset     synthetic-set-v1");
    expect(text).toContain("A0-base / sc-02 / 0: failed -- model refused the request");
    expect(text).toContain("A1-terse / sc-03 / 0: skipped");
    expect(text).toContain("ARTIFACTS (4, verified now against the files they point at): referenced 4");
  });

  test("a legacy run shows everything it lacks as missing with the reason, never blank", async () => {
    const project = cli.create();
    const built = legacyRun(project.runs);
    await imported(project, built);

    const report = await show(project, built.runId);
    const absent = [
      report.startedAt,
      report.completion,
      report.configuration,
      report.dataset,
      report.scenarioDigestCovers,
      report.sourceState?.commit,
      report.sourceState?.dirty,
      report.sourceState?.changedPaths,
    ];
    for (const field of absent) {
      expect(field?.state).toBe("missing");
      expect(field?.state === "missing" && field.reason.length > 0).toBe(true);
    }
    expect(report.callsRecorded).toBe(false);

    const text = (await project.cli(["show", built.runId])).stdout;
    for (const label of [
      "started",
      "source",
      "dataset",
      "digests",
      "config",
      "origin",
      "status",
      "question",
    ]) {
      const line = text.split("\n").find((l) => l.trim().startsWith(label));
      expect(line, label).toBeDefined();
      expect(line, label).toMatch(/missing \(.+\)|unknown -- missing \(.+\)/);
    }
    // Absent call data is not presented as zero calls and zero cost.
    expect(text).toContain("this source records no calls, so they are unknown, not zero");
    expect(text).not.toContain("$0.0000");
    expect(text).not.toMatch(/undefined|null|NaN/);
    const rows = (await project.cli(["show", built.runId, "--trials"])).stdout;
    expect(rows).toContain("; origin missing; calls missing;");

    const listed = (await project.cli(["list"])).stdout;
    expect(listed).toContain("unknown -- missing (");
    expect(listed).not.toContain("$0.0000");
  });

  test("execution origin is shown: live for one run, mock for another", async () => {
    const project = cli.create();
    const live = multiArmLiveRun(project.runs);
    const mock = mockRun(project.runs);
    await imported(project, live);
    await imported(project, mock);

    expect((await show(project, live.runId)).origin).toBe("live");
    const mocked = await show(project, mock.runId);
    expect(mocked.origin).toBe("mock");
    expect(mocked.calls).toMatchObject({
      byOrigin: { live: 0, mock: 15, replay: 0 },
      billedUsd: 0,
      notBilledCalls: 15,
    });
    expect(mocked.configuration).toEqual({ state: "known", value: { mode: "mock", repetitions: 1 } });

    expect((await project.cli(["show", live.runId])).stdout).toContain("origin      live");
    expect((await project.cli(["show", mock.runId])).stdout).toContain("origin      mock");
    const listing = (await project.cli(["list", "--json"])).json<ProjectListing>();
    expect(listing.runs.map((r) => [r.key.runId, r.origin])).toEqual([
      [live.runId, "live"],
      [mock.runId, "mock"],
    ]);
  });

  test("work whose outcome or cost is unknown stays unknown rather than counting as zero", async () => {
    const project = cli.create();
    const lost = interruptedPaidCallRun(project.runs);
    const free = unknownCostRun(project.runs);
    await imported(project, lost);
    await imported(project, free);

    const interrupted = await show(project, lost.runId);
    expect(interrupted.completion).toEqual({ state: "known", value: "interrupted" });
    expect(interrupted.calls).toMatchObject({
      byStatus: { unknown: 1 },
      unknownCostCalls: 1,
      billedUsd: 0.025,
    });
    expect(interrupted.failures.map((f) => [f.outcome, f.callsWithoutOutcome])).toEqual([
      ["interrupted", 1],
      ["interrupted", 0],
    ]);
    expect((await project.cli(["show", lost.runId])).stdout).toContain(
      "1 call dispatched with no recorded outcome",
    );
    expect((await show(project, free.runId)).calls).toMatchObject({ unknownCostCalls: 1, billedUsd: 0.025 });
  });
});

describe("warnings", () => {
  test("an unsigned bank and a dirty tree appear in list and in show, with the changed paths", async () => {
    const project = cli.create();
    const warned = unsignedDirtyMockRun(project.runs);
    const clean = multiArmLiveRun(project.runs);
    await imported(project, warned);
    await imported(project, clean);

    const listed = (await project.cli(["list"])).stdout;
    expect(listed).toContain("WARNING unsigned_bank:");
    expect(listed).toContain("WARNING dirty_tree:");
    expect(listed).toContain("src/bank/questions.json");

    const shown = (await project.cli(["show", warned.runId])).stdout;
    expect(shown).toContain("WARNING unsigned_bank:");
    expect(shown).toContain("WARNING dirty_tree:");
    expect(shown).toContain("changed paths src/prompts/answer.ts, src/bank/questions.json");
    expect((await project.cli(["show", clean.runId])).stdout).toContain("warnings: none");

    const json = await show(project, warned.runId);
    expect(json.warnings.map((w) => w.code)).toEqual(["unsigned_bank", "dirty_tree"]);
  });

  test("travel with the run's assessments, in the list and when an assessment is shown on its own", async () => {
    const project = cli.create();
    const warned = unsignedDirtyMockRun(project.runs);
    const clean = multiArmLiveRun(project.runs);
    await imported(project, warned);
    await imported(project, clean);

    const listing = (await project.cli(["list", "--json"])).json<ProjectListing>();
    const ofWarned = listing.assessments.filter((a) => a.run.runId === warned.runId);
    const ofClean = listing.assessments.filter((a) => a.run.runId === clean.runId);
    expect(ofWarned).toHaveLength(2);
    expect(ofWarned.every((a) => a.warnings.map((w) => w.code).join() === "unsigned_bank,dirty_tree")).toBe(
      true,
    );
    expect(ofClean.every((a) => a.warnings.length === 0)).toBe(true);

    const alone = await project.cli(["show", ofWarned[0]?.id ?? ""]);
    expect(alone.code).toBe(0);
    expect(alone.stdout).toContain("WARNING unsigned_bank:");
    expect(alone.stdout).toContain("WARNING dirty_tree:");
    const detail = (await project.cli(["show", ofWarned[0]?.id ?? "", "--json"])).json<AssessmentDetail>();
    expect(detail.warnings.map((w) => w.code)).toEqual(["unsigned_bank", "dirty_tree"]);
  });
});

describe("call counts and cost", () => {
  for (const [name, build] of Object.entries(syntheticCases)) {
    test(`match the source's own summary, arm by arm: ${name}`, async () => {
      const project = cli.create();
      const built: BuiltRun = build(project.runs);
      await imported(project, built);

      const report = await show(project, built.runId);
      expect(report.arms.map((a) => a.armId)).toEqual([...built.arms]);
      for (const arm of report.arms) {
        const expected = built.summary.arms[arm.armId];
        expect({
          trials: arm.outcomes.trials,
          completed: arm.outcomes.completed,
          failed: arm.outcomes.failed,
          skipped: arm.outcomes.skipped,
          interrupted: arm.outcomes.interrupted,
          calls: { total: arm.calls.calls, live: arm.calls.byOrigin.live, mock: arm.calls.byOrigin.mock },
          unknownOutcomeCalls: arm.calls.byStatus.unknown,
          unknownCostCalls: arm.calls.unknownCostCalls,
          costUsd: round4(arm.calls.billedUsd),
        }).toEqual(expected as NonNullable<typeof expected>);
      }
      const text = (await project.cli(["show", built.runId])).stdout;
      for (const summary of Object.values(built.summary.arms)) {
        expect(text).toContain(`billed $${summary.costUsd.toFixed(4)} over`);
      }
    });
  }
});

describe("a warning that says no calls were recorded, from a source other than research results", () => {
  const warning = { code: "no_calls_recorded", message: "An invented notice from another adapter." };

  /** A native run carrying that warning, with its calls kept or removed. */
  async function stored(project: TestProject, calls: "kept" | "none"): Promise<string> {
    const built = multiArmLiveRun(project.runs);
    const store = openStore({ project: "demo", path: project.storePath });
    await importFromAdapter(store, referenceAdapter, {
      location: built.location,
      transform: (records) =>
        records.flatMap((r): AnyRecord[] => {
          if (r.kind === "run") return [{ ...r, warnings: [warning] }];
          if (calls === "kept") return [r];
          // Evaluations name exact trial versions, so they go with the calls.
          if (r.kind === "evaluation" || r.kind === "assessment") return [];
          return [r.kind === "observation" ? { ...r, calls: [] } : r];
        }),
    });
    store.close();
    return built.runId;
  }

  test.each([
    ["kept", 30],
    ["none", 0],
  ] as const)("leaves the counts and its own message (calls %s)", async (calls, total) => {
    const project = cli.create();
    const runId = await stored(project, calls);

    const report = await show(project, runId);
    const listing = (await project.cli(["list", "--json"])).json<ProjectListing>();
    for (const view of [report, listing.runs[0]]) {
      expect(view?.callsRecorded).toBe(true);
      expect(view?.calls.calls).toBe(total);
      expect(view?.warnings).toEqual([warning]);
    }
    for (const args of [["list"], ["show", runId, "--trials"]]) {
      const text = (await project.cli(args)).stdout;
      expect(text).toContain(`calls ${total} (live ${total},`);
      expect(text).toContain(`no_calls_recorded: ${warning.message}`);
      expect(text).not.toContain("missing (this source records no calls");
      expect(text).not.toContain("calls missing");
    }
  });
});

describe("artifacts are verified when shown", () => {
  test("missing, changed, and unverifiable are told apart from available", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const output = (name: string): string => join(built.location, "outputs", "A0-base", name);

    const before = await show(project, built.runId, "--arm", "A0-base");
    expect(before.artifacts).toMatchObject({ verified: true, total: 10, counts: { referenced: 10 } });

    rmSync(output("sc-01.0.txt"));
    writeFileSync(output("sc-01.1.txt"), "someone edited this output\n");
    const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
    if (canLock) chmodSync(output("sc-02.0.txt"), 0o000);
    try {
      const after = await show(project, built.runId, "--arm", "A0-base");
      const byName = new Map(after.artifacts.entries.map((a) => [a.name, a]));
      expect(byName.get("A0-base/sc-01.0.txt")?.availability).toBe("missing");
      expect(byName.get("A0-base/sc-01.1.txt")?.availability).toBe("changed");
      expect(byName.get("A0-base/sc-01.1.txt")?.reason).toBeString();
      expect(after.artifacts.counts).toMatchObject({
        missing: 1,
        changed: 1,
        unverifiable: canLock ? 1 : 0,
        referenced: canLock ? 7 : 8,
      });

      const text = (await project.cli(["show", built.runId, "--arm", "A0-base"])).stdout;
      expect(text).toMatch(/^ {2}missing +A0-base\/sc-01\.0\.txt/m);
      expect(text).toMatch(/^ {2}changed +A0-base\/sc-01\.1\.txt/m);
      if (canLock) expect(text).toMatch(/^ {2}unverifiable +A0-base\/sc-02\.0\.txt/m);
      expect(text).not.toMatch(/^ {2}referenced +A0-base\/sc-03/m); // available ones are only listed with --artifacts
      const everything = (await project.cli(["show", built.runId, "--arm", "A0-base", "--artifacts"])).stdout;
      expect(everything).toMatch(/^ {2}referenced +A0-base\/sc-03\.0\.txt/m);
    } finally {
      if (canLock) chmodSync(output("sc-02.0.txt"), 0o600);
    }
  });

  test("the stored evidence is not changed by finding a file altered", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const before = (await project.cli(["list", "--json"])).json<ProjectListing>().counts;
    writeFileSync(join(built.location, "outputs", "A0-base", "sc-01.0.txt"), "edited\n");
    await show(project, built.runId);
    expect((await project.cli(["list", "--json"])).json<ProjectListing>().counts).toEqual(before);
  });
});

describe("assessment populations", () => {
  test("the original and the reviewed population, with amended and carried-forward counts and supersedes", async () => {
    const project = cli.create();
    const built = reviewedRun(project.runs);
    await imported(project, built);

    const report = await show(project, built.runId, "--arm", "A0-base", "--trials");
    const byLabel = new Map(report.assessments.map((a) => [a.label, a]));
    const original = byLabel.get("original");
    const reviewed = byLabel.get("reviewed-1");
    if (original === undefined || reviewed === undefined) throw new Error("populations missing");

    expect(original.membership).toEqual({
      total: 10,
      original: 10,
      amended: 0,
      carriedForward: 0,
      unassessed: 0,
    });
    expect(reviewed.membership).toEqual({
      total: 10,
      original: 0,
      amended: 8,
      carriedForward: 2,
      unassessed: 0,
    });
    expect(reviewed.supersedes).toEqual({ id: original.id, label: "original" });
    expect(original.supersedes).toBeNull();

    // Exact member identities: the trials of the arm, once each, in both populations.
    const trials = report.trials.map((t) => t.identity).sort();
    expect(original.members.map((m) => m.trial)).toEqual(trials);
    expect(reviewed.members.map((m) => m.trial)).toEqual(trials);
    const keyOf = new Map(report.trials.map((t) => [t.identity, t.key]));
    const amended = reviewed.members
      .filter((m) => m.basis === "amended")
      .map((m) => keyOf.get(m.trial))
      .map((key) => (key?.scheme === "native" ? `${key.scenarioId}/${key.repetition}` : "?"))
      .sort();
    const expectedAmended = built.trials
      .filter((t) => t.key.armId === "A0-base" && t.amendedIn.length > 0)
      .map((t) => `${t.key.scenarioId}/${t.key.repetition}`)
      .sort();
    expect(amended).toEqual(expectedAmended);
    // Nothing counted twice: one member per trial, and an amendment replaces its original rather than adding to it.
    expect(new Set(reviewed.members.map((m) => m.trial)).size).toBe(reviewed.members.length);
    expect(reviewed.members.map((m) => m.evaluation)).not.toEqual(original.members.map((m) => m.evaluation));
    expect(reviewed.members.filter((m) => m.basis === "carried_forward").map((m) => m.evaluation)).toEqual(
      original.members
        .filter((m) => reviewed.members.some((r) => r.trial === m.trial && r.basis === "carried_forward"))
        .map((m) => m.evaluation),
    );

    const text = (await project.cli(["show", built.runId, "--arm", "A0-base"])).stdout;
    expect(text).toContain("members 10: original 10, amended 0, carried forward 0; unassessed 0");
    expect(text).toContain("members 10: original 0, amended 8, carried forward 2; unassessed 0");
    expect(text).toContain("supersedes: original assessment:sha256:");
  });

  test("an assessment can be shown by id, with its members listed on request", async () => {
    const project = cli.create();
    const built = reviewedRun(project.runs);
    await imported(project, built);
    const listing = (await project.cli(["list", "--json"])).json<ProjectListing>();
    const reviewed = listing.assessments.find((a) => a.label === "reviewed-1" && a.armId === "A0-base");
    if (reviewed === undefined) throw new Error("no reviewed population");

    // A short prefix of the id is enough when it is unique.
    const result = await project.cli(["show", reviewed.id.slice(0, 24), "--members"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("assessment reviewed-1");
    expect(result.stdout.match(/^ {6}amended +/gm)).toHaveLength(8);
    expect(result.stdout.match(/^ {6}carried_forward +/gm)).toHaveLength(2);
    expect((await project.cli(["show", reviewed.id, "--arm", "A0-base"])).code).toBe(2);
  });

  test("an incomplete review stays visible as unassessed and pending work", async () => {
    const project = cli.create();
    const built = failedAndSkippedRun(project.runs);
    await imported(project, built);
    const skippedArm = (await show(project, built.runId, "--arm", "A1-terse")).assessments[0];
    expect(skippedArm?.membership).toMatchObject({ total: 2, unassessed: 1 });
    expect((await project.cli(["show", built.runId, "--arm", "A1-terse"])).stdout).toContain("unassessed 1");
  });
});

describe("naming what to show", () => {
  test("accepts a run key or a unique prefix of its record id, and says when nothing matches", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const id = (await show(project, built.runId)).id ?? "";

    expect((await project.cli(["show", id.slice(0, 20)])).code).toBe(0);
    expect((await project.cli(["show", `native:${built.runId}`])).code).toBe(0);
    const nothing = await project.cli(["show", "no-such-run"]);
    expect(nothing.code).toBe(8);
    expect(nothing.stderr).toContain('nothing matches "no-such-run"');
  });

  test("shows nothing yet for a project with no store, without creating one", async () => {
    const project = cli.create();
    const listed = await project.cli(["list"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("not created yet");
    expect(listed.stdout).toContain("RUNS (0)");
    expect((await project.cli(["list", "--json"])).json<ProjectListing>().runs).toEqual([]);
    const shown = await project.cli(["show", "anything"]);
    expect(shown.code).toBe(8);
    expect(await Bun.file(project.storePath).exists()).toBe(false);
  });

  test("reports a blank or foreign file at the store path as not a store, and leaves it alone", async () => {
    const project = cli.create();
    mkdirSync(dirname(project.storePath), { recursive: true });
    for (const content of ["", "not a database\n".repeat(50)]) {
      writeFileSync(project.storePath, content);
      for (const args of [["list"], ["show", "anything"]]) {
        const result = await project.cli(args);
        expect(result.code, args.join(" ")).toBe(7);
        expect(result.stderr).toContain("is not an Assay store");
      }
      expect(statSync(project.storePath).size).toBe(content.length);
      expect(readdirSync(dirname(project.storePath))).toEqual(["store.sqlite"]);
    }
  });
});

describe("the text a person reads", () => {
  test("show, for a mock run with an unsigned bank and a dirty tree", async () => {
    const project = cli.create();
    const built = unsignedDirtyMockRun(project.runs);
    await imported(project, built);
    const result = await project.cli(["show", built.runId, "--trials", "--artifacts"]);
    expect(withoutPaths(result.stdout, project)).toMatchSnapshot();
  });

  test("import, for the same run", async () => {
    const project = cli.create();
    const built = unsignedDirtyMockRun(project.runs);
    const result = await project.cli(["import", built.location]);
    expect(withoutPaths(result.stdout, project)).toMatchSnapshot();
  });
});
