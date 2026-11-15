import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ComparisonReport } from "@assay/compare";
import type { ProjectListing } from "@assay/inspect";
import type { AnyRecord } from "@assay/records";
import { openStore } from "@assay/store";
import type { Store } from "@assay/store";
import {
  REFERENCE_SCORER_COMMIT,
  SYNTHETIC_MODEL,
  SYNTHETIC_RATE_USD,
  importFromAdapter,
  lockedEvaluation,
  referenceAdapter,
  writeFrameworkRun,
} from "@assay/testing";
import { loadFailureOrRefusal } from "../src/commands";
import { main } from "../src/main";
import {
  CLASS_MODULE,
  COUNTING_MODULE,
  FAILING_ASSESS_MODULE,
  FROZEN_MODULE,
  FUTURE_CONTRACT_MODULE,
  JUDGE_MODULE,
  NOW,
  RACING_MODULE,
  downgradeStore,
  storeVersion,
  useCli,
} from "./support/harness";
import type { TestProject } from "./support/harness";

// What a person sees from `assay rescore`, driven through the CLI against a real project directory,
// configuration, and store in a temp directory. The run is synthetic, written to disk in the reference
// format and imported through the reference adapter, whose `assess` is a deterministic local scorer.
// The spending, hosted, and faulty cases load other adapter modules through the configuration, the way a
// project names its own. No model and no network are involved anywhere.

const cli = useCli();

interface Listing {
  readonly assessments: ProjectListing["assessments"];
  readonly counts: ProjectListing["counts"];
}

const listing = async (project: TestProject): Promise<Listing> =>
  (await project.cli(["list", "--json"])).json<Listing>();

/** Writes one small run, imports it through the CLI, and finds its original assessment. */
async function imported(project: TestProject, options: { readonly scenarios?: number } = {}) {
  const built = writeFrameworkRun(project.runs, {
    runId: "run-1",
    arms: ["A0-base"],
    scenarios: options.scenarios ?? 3,
    repetitions: 2,
    git: { commit: "aaa1111", dirty: false, changedPaths: [] },
  });
  const result = await project.cli(["import", built.location]);
  expect(result.code).toBe(0);
  const original = (await listing(project)).assessments.find((a) => a.label === "original");
  if (original === undefined) throw new Error("no original assessment");
  return { built, original: original.id };
}

const rescoreArgs = (id: string, ...rest: string[]) => [
  "rescore",
  id,
  "--label",
  "corrected",
  "--evaluator",
  "gates@4",
  ...rest,
];

/** Every file under a directory with its digest, to show nothing was written. */
function fingerprint(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[relative(root, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return files;
}

interface RescoreJson {
  readonly project: string;
  readonly store: string;
  readonly adapter: { readonly name: string; readonly version: string; readonly system: string };
  readonly assessedAt: string;
  readonly basis: { readonly id: string; readonly label: string };
  readonly assessment: {
    readonly id: string;
    readonly label: string;
    readonly armId: string | null;
    readonly evaluator: {
      readonly id: string;
      readonly revision: string;
      readonly kind: string;
      readonly scorerCommit: { readonly state: string; readonly value: string };
    };
    readonly scorer: { readonly commit: string; readonly dirty: boolean; readonly changedPaths: string[] };
    readonly settings: Record<string, unknown>;
  };
  readonly attempt: string;
  readonly operation: {
    readonly name: string;
    readonly basis: string;
    readonly destination: { readonly kind: string };
    readonly spend: { readonly state: string; readonly control?: string; readonly capUsd?: number };
    readonly artifacts: readonly string[];
    readonly usage?: {
      readonly calls: number;
      readonly cost: { readonly basis: string; readonly usd?: number };
    };
  };
  readonly evaluations: number;
  readonly status: "stored" | "already_present" | "conflicts";
  readonly records: { readonly stored: number; readonly unchanged: number; readonly conflicts: number };
}

describe("rescoring saved outputs", () => {
  test("records a new assessment under the corrected scorer and says what was assessed, by what, and what was recorded", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const result = await project.cli(rescoreArgs(original));

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const text = result.stdout;
    expect(text).toMatch(
      /^rescored original \(arm A0-base\), run run-1 \(native\), suite answers, \S+sha256:[0-9a-f]{12}/,
    );
    expect(text).toContain("the original assessment and its evaluations are unchanged");
    expect(text).toMatch(
      /new assessment corrected \(arm A0-base\), run run-1 \(native\), suite answers, \S+sha256:[0-9a-f]{12} {3}newly stored/,
    );
    expect(text).toContain(`store ${project.storePath}`);
    expect(text).toContain(
      `evaluator gates revision 4 (deterministic); scorer commit ${REFERENCE_SCORER_COMMIT}, clean`,
    );
    expect(text).toContain("evaluations recorded: 6");
    expect(text).toContain("usage: none (this evaluator does not spend)");
    expect(text).toContain("spend: not required");
    expect(text).toContain("destination: local: nothing left this machine");
    expect(text).toContain("outputs verified against their recorded digests before scoring: 6");
    expect(text).toContain(`assessed at ${NOW} through adapter reference`);
    expect(text).toMatch(/records: stored 8, unchanged 0, conflicts 0 \(of 8 records\)/);
    expect(text).toContain(`compare it with the original: assay compare --baseline ${original} --candidate `);
    expect(text).not.toContain("CONFLICTS");
  });

  test("leaves the original and the source files as they were, and the two can be compared with the scorer difference shown", async () => {
    const project = cli.create();
    const { built, original } = await imported(project);
    const sourceBefore = fingerprint(built.location);
    const shownBefore = (await project.cli(["show", original, "--members"])).stdout;
    const countsBefore = (await listing(project)).counts;

    const result = await project.cli(rescoreArgs(original, "--json"));
    expect(result.code).toBe(0);
    const json = result.json<RescoreJson>();
    expect(json.basis.id).toBe(original);
    expect(json.assessment.id).not.toBe(original);

    // The source files are untouched; the original is exactly what it was; nothing was added but the new records.
    expect(fingerprint(built.location)).toEqual(sourceBefore);
    expect((await project.cli(["show", original, "--members"])).stdout).toBe(shownBefore);
    const after = await listing(project);
    expect(after.assessments.map((a) => a.label).sort()).toEqual(["corrected", "original"]);
    expect(after.counts.assessment.identities).toBe(countsBefore.assessment.identities + 1);
    expect(after.counts.evaluation.identities).toBe(countsBefore.evaluation.identities + 6);
    expect(after.counts.assessment.conflicts + after.counts.evaluation.conflicts).toBe(0);

    const compared = await project.cli([
      "compare",
      "--baseline",
      original,
      "--candidate",
      json.assessment.id,
      "--json",
    ]);
    expect(compared.code).toBe(0);
    const report = compared.json<ComparisonReport>();
    expect(report.comparability.flags.map((f) => f.code)).toContain("scorer_differs");
    expect(report.baseline.scorerAttribution).toEqual({ state: "known", value: "aaa1111" });
    expect(report.candidate.scorerAttribution).toEqual({ state: "known", value: REFERENCE_SCORER_COMMIT });
    const text = (await project.cli(["compare", "--baseline", original, "--candidate", json.assessment.id]))
      .stdout;
    expect(text).toContain("scorer attribution aaa1111");
    expect(text).toContain(`scorer attribution ${REFERENCE_SCORER_COMMIT}`);
    expect(text).toContain("- scorer_differs [both]");
  });

  test("--json prints the structured outcome with the scorer's own identity, the attempt, and what was verified", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const result = await project.cli(rescoreArgs(original, "--json"));
    expect(result.stderr).toBe("");
    const json = result.json<RescoreJson>();

    expect(json).toMatchObject({
      project: "demo",
      store: project.storePath,
      adapter: { name: "reference", system: "refbench" },
      assessedAt: NOW,
      status: "stored",
      evaluations: 6,
      records: { stored: 8, unchanged: 0, conflicts: 0 },
    });
    expect(json.assessment).toMatchObject({
      label: "corrected",
      armId: "A0-base",
      evaluator: {
        id: "gates",
        revision: "4",
        kind: "deterministic",
        scorerCommit: { state: "known", value: REFERENCE_SCORER_COMMIT },
      },
      scorer: { commit: REFERENCE_SCORER_COMMIT, dirty: false, changedPaths: [] },
    });
    expect(json.operation).toMatchObject({
      name: "assess",
      basis: original,
      destination: { kind: "local" },
      spend: { state: "not_required" },
    });
    expect(json.operation.artifacts).toHaveLength(6);
    expect(json.operation.usage).toBeUndefined();
    expect(json.attempt).toStartWith("source:sha256:");
  });

  test("the same rescore again is a no-op, and says so, whatever the time", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const first = (await project.cli(rescoreArgs(original, "--json"))).json<RescoreJson>();
    const countsBefore = JSON.stringify((await listing(project)).counts);

    const again = await project.cli(rescoreArgs(original));
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("already stored: this rescore was recorded before, so nothing was added");
    expect(again.stdout).toContain("records: stored 0, unchanged 8, conflicts 0");

    // A later clock changes nothing either: the same result is the same assessment.
    let stdout = "";
    const later = await main(rescoreArgs(original, "--json"), {
      stdout: (t) => {
        stdout += t;
      },
      stderr: () => {},
      env: project.env,
      cwd: project.dir,
      now: () => new Date("2031-09-09T09:09:09.000Z"),
    });
    expect(later).toBe(0);
    const json = JSON.parse(stdout) as RescoreJson;
    expect(json).toMatchObject({ status: "already_present", records: { stored: 0, unchanged: 8 } });
    expect(json.assessment.id).toBe(first.assessment.id);
    expect(json.assessedAt).toBe("2031-09-09T09:09:09.000Z");
    expect(JSON.stringify((await listing(project)).counts)).toBe(countsBefore);
  });

  test("the clock is injected: two projects rescored at the same time print the same thing", async () => {
    const outputs: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const project = cli.create();
      const { original } = await imported(project);
      const result = await project.cli(rescoreArgs(original));
      outputs.push(result.stdout.split(project.storePath).join("<store>"));
    }
    expect(outputs[0]).toBe(outputs[1] as string);
    expect(outputs[0]).toContain(`assessed at ${NOW}`);
  });

  test("a label that is another result for the same evaluator is a different assessment beside the first", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const a = (await project.cli(rescoreArgs(original, "--json"))).json<RescoreJson>();
    const b = (
      await project.cli(["rescore", original, "--label", "second", "--evaluator", "gates@4", "--json"])
    ).json<RescoreJson>();
    expect(b.assessment.id).not.toBe(a.assessment.id);
    expect(b.status).toBe("stored");
    expect((await listing(project)).assessments.map((x) => x.label).sort()).toEqual([
      "corrected",
      "original",
      "second",
    ]);
  });

  test("settings are given as JSON or as a file, and are recorded on the new assessment", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const inline = (
      await project.cli([
        "rescore",
        original,
        "--label",
        "v2",
        "--evaluator",
        "gates",
        "--settings",
        '{"expectationRevision":"v2"}',
        "--json",
      ])
    ).json<RescoreJson>();
    expect(inline.assessment.settings).toMatchObject({ expectationRevision: "v2", checks: "corrected" });
    expect(inline.assessment.evaluator.revision).toBe("4");

    writeFileSync(join(project.dir, "settings.json"), '{"expectationRevision":"v3"}');
    const fromFile = (
      await project.cli([
        "rescore",
        original,
        "--label",
        "v3",
        "--evaluator",
        "gates@4",
        "--settings",
        "@settings.json",
        "--json",
      ])
    ).json<RescoreJson>();
    expect(fromFile.assessment.settings).toMatchObject({ expectationRevision: "v3" });
    expect(fromFile.assessment.id).not.toBe(inline.assessment.id);
  });
});

describe("a rescore command line that cannot be right is refused before anything is read", () => {
  test.each([
    [["rescore", "x", "--evaluator", "gates@4"], "needs a label"],
    [["rescore", "x", "--label", "  ", "--evaluator", "gates@4"], "needs a label"],
    [["rescore", "x", "--label", "l"], "--evaluator"],
    [["rescore", "x", "--label", "l", "--evaluator", "@4"], "is not an evaluator"],
    [["rescore", "x", "--label", "l", "--evaluator", "gates@"], "is not an evaluator"],
    [["rescore", "x", "--label", "l", "--evaluator", "gates", "--settings", "{nope"], "not valid JSON"],
    [["rescore", "x", "--label", "l", "--evaluator", "gates", "--settings", "[1]"], "must be a JSON object"],
    [["rescore", "x", "--label", "l", "--evaluator", "gates", "--settings", "@missing.json"], "cannot read"],
    [
      ["rescore", "x", "--label", "l", "--evaluator", "gates", "--spend-cap", "2"],
      "does nothing without --authorize-spend",
    ],
    [
      ["rescore", "x", "--label", "l", "--evaluator", "gates", "--authorize-spend", "--spend-cap", "lots"],
      "takes an amount in USD",
    ],
    [
      ["rescore", "x", "--label", "l", "--evaluator", "gates", "--authorize-spend", "--spend-cap=-1"],
      "takes an amount in USD",
    ],
    [["rescore"], "needs an argument"],
    [["rescore", "a", "b", "--label", "l", "--evaluator", "g"], "takes no more than 1"],
    [["compare", "--label", "l"], "compare does not take --label"],
    [["show", "x", "--authorize-spend"], "show does not take --authorize-spend"],
  ] as const)("%j", async (args, message) => {
    const project = cli.create();
    const result = await project.cli(args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(await Bun.file(project.storePath).exists()).toBe(false);
  });

  test("the usage line and the help text name the command and its options", async () => {
    const project = cli.create();
    const help = await project.cli(["--help"]);
    expect(help.stdout).toContain("assay rescore <assessment> --label <text> --evaluator <id[@revision]>");
    for (const option of ["--label", "--evaluator", "--settings", "--authorize-spend", "--spend-cap"]) {
      expect(help.stdout).toContain(option);
    }
    const bad = await project.cli(["rescore", "--bogus"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain(
      "usage: assay rescore <assessment-id> --label <text> --evaluator <id[@revision]>",
    );
  });
});

describe("what is not found", () => {
  test("an assessment that is not stored is exit 8 and stores nothing", async () => {
    const project = cli.create();
    await imported(project);
    const counts = (await listing(project)).counts;
    const result = await project.cli(rescoreArgs(`assessment:sha256:${"0".repeat(64)}`));
    expect(result.code).toBe(8);
    expect(result.stderr).toContain("assessment:sha256:");
    expect((await listing(project)).counts).toEqual(counts);
  });

  test("a run is not an assessment to rescore", async () => {
    const project = cli.create();
    await imported(project);
    const result = await project.cli(rescoreArgs("run-1"));
    expect(result.code).toBe(8);
    expect(result.stderr).toContain("names a run, not an assessment");
  });

  test("a project with no store has nothing to rescore, and none is created", async () => {
    const project = cli.create();
    const result = await project.cli(rescoreArgs("anything"));
    expect(result.code).toBe(8);
    expect(result.stderr).toContain("nothing to rescore");
    expect(await Bun.file(project.storePath).exists()).toBe(false);
  });
});

describe("saved outputs that are not as recorded", () => {
  test("a missing, a changed, and a rewritten output are each named with the trial, the availability, and the reason; nothing is stored", async () => {
    const project = cli.create();
    const { built, original } = await imported(project);
    appendFileSync(join(built.location, "outputs/A0-base/sc-01.0.txt"), "edited later\n");
    rmSync(join(built.location, "outputs/A0-base/sc-02.0.txt"));
    writeFileSync(
      join(built.location, "outputs/A0-base/sc-03.0.txt"),
      "synthetic output for A0-base on sc-03 (repetition 0)\n".replace("0", "O"),
    );
    const counts = (await listing(project)).counts;

    const result = await project.cli(rescoreArgs(original));

    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    const lines = result.stderr.split("\n");
    expect(lines[0]).toBe("assay: rescore refused: 3 saved outputs not as recorded:");
    expect(result.stderr).toMatch(
      /- run-1\/A0-base\/sc-01\.0\.txt \(trial \S*A0-base\S*sc-01\S*\) is changed: .*bytes/,
    );
    expect(result.stderr).toMatch(/- run-1\/A0-base\/sc-02\.0\.txt \(trial .*\) is missing: /);
    expect(result.stderr).toMatch(
      /- run-1\/A0-base\/sc-03\.0\.txt \(trial .*\) is changed: same size, different content/,
    );
    expect(result.stderr).toContain("Nothing was scored or stored.");
    expect((await listing(project)).counts).toEqual(counts);
  });

  test("with --json the refusal is one object on stderr with the same exit code", async () => {
    const project = cli.create();
    const { built, original } = await imported(project);
    rmSync(join(built.location, "outputs/A0-base/sc-02.0.txt"));
    const result = await project.cli(rescoreArgs(original, "--json"));
    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    const error = (JSON.parse(result.stderr) as { error: { code: number; message: string } }).error;
    expect(error.code).toBe(10);
    expect(error.message).toContain("sc-02.0.txt");
  });

  test("an output that changes after verification and before the scorer reads it is refused, not scored", async () => {
    const project = cli.create();
    const { built, original } = await imported(project);
    project.writeConfig({
      adapter: {
        module: RACING_MODULE,
        export: "createAdapter",
        options: { edit: join(built.location, "outputs/A0-base/sc-01.0.txt") },
      },
    });
    const counts = (await listing(project)).counts;
    const result = await project.cli(rescoreArgs(original));
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("sc-01.0.txt is changed");
    expect((await listing(project)).counts).toEqual(counts);
  });
});

describe("a project's own protocol", () => {
  const locked = (records: readonly AnyRecord[]): readonly unknown[] =>
    records.map((record) => {
      if (record.kind === "run") {
        return {
          ...record,
          warnings: [
            ...record.warnings,
            {
              code: "locked_evaluation_protocol",
              message: "held-out truth was opened once; no further look",
            },
          ],
        };
      }
      if (record.kind === "assessment") {
        return {
          ...record,
          settings: {
            protocol: {
              kind: "locked_evaluation",
              generic_rescore: "refused",
              refusal_reason: "held-out truth was opened once with one frozen rule",
            },
          },
        };
      }
      return record;
    });

  test("a locked evaluation is refused, with every statement of the protocol and where it was made", async () => {
    const project = cli.create();
    const built = writeFrameworkRun(project.runs, {
      runId: "run-1",
      arms: ["A0-base"],
      scenarios: 3,
      repetitions: 2,
    });
    const store = openStore({ project: "demo", path: project.storePath });
    try {
      await importFromAdapter(store, referenceAdapter, { location: built.location, transform: locked });
    } finally {
      store.close();
    }
    const original = (await listing(project)).assessments.find((a) => a.label === "original")?.id as string;
    const counts = (await listing(project)).counts;

    const result = await project.cli(rescoreArgs(original));

    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    expect(result.stderr).toStartWith("assay: rescore refused, 1 reason:\n");
    expect(result.stderr).toContain(
      "permission: rescore is not permitted: the protocol forbids reassessing this evidence",
    );
    expect(result.stderr).toContain("held-out truth was opened once with one frozen rule");
    expect(result.stderr).toContain(
      "    stated in the assessment's settings.protocol: held-out truth was opened once with one frozen rule",
    );
    expect(result.stderr).toContain(
      "    stated in the run's locked_evaluation_protocol warning: held-out truth was opened once; no further look",
    );
    expect(result.stderr).toContain("nothing was run or stored");
    expect((await listing(project)).counts).toEqual(counts);
  });
});

describe("a locked evaluation, whatever the adapter offers", () => {
  // Shaped as Pho's adapter writes it: settings.protocol on each assessment, the same in the run's
  // configuration, and the run warning locked_evaluation_protocol. Pho's adapter is import-only.
  const REASON =
    "held-out truth was opened once with one frozen rule; a generic rescore would be a further look at it";
  const NOT_OFFERED = {
    module: FAILING_ASSESS_MODULE,
    export: "createAdapter",
    options: { fault: "not-offered" },
  };

  function lockedProject() {
    const project = cli.create();
    const locked = lockedEvaluation();
    const store = openStore({ project: "demo", path: project.storePath });
    try {
      store.importRecords(locked.records);
    } finally {
      store.close();
    }
    return { project, id: locked.candidate as string };
  }

  const storeBytes = (project: TestProject) => readFileSync(project.storePath);

  test("an import-only adapter is refused for the protocol (exit 10), quoting where and why, not for offering no assess", async () => {
    const { project, id } = lockedProject();
    project.writeConfig({ adapter: NOT_OFFERED });
    const before = storeBytes(project);

    const result = await project.cli(rescoreArgs(id));

    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    expect(result.stderr).toStartWith("assay: rescore refused, 1 reason:\n");
    expect(result.stderr).not.toContain("does not offer assess");
    expect(result.stderr).toContain("the protocol forbids reassessing this evidence");
    expect(result.stderr).toContain(`stated in the assessment's settings.protocol: ${REASON}`);
    expect(result.stderr).toContain(`stated in the run's locked_evaluation_protocol warning: ${REASON}`);
    expect(result.stderr).toContain("nothing was run or stored");
    expect(storeBytes(project).equals(before)).toBe(true);
    expect((await listing(project)).assessments).toHaveLength(2);
  });

  test("an adapter that offers assess is refused with the same statements, and its scorer never runs", async () => {
    const { project, id } = lockedProject();
    const log = join(project.dir, "assess-calls.log");
    project.writeConfig({ adapter: { module: COUNTING_MODULE, export: "createAdapter", options: { log } } });
    const withAssess = await project.cli(rescoreArgs(id));
    project.writeConfig({ adapter: NOT_OFFERED });
    const importOnly = await project.cli(rescoreArgs(id));
    expect(withAssess.code).toBe(10);
    expect(importOnly.code).toBe(10);
    expect(importOnly.stderr).toBe(withAssess.stderr);
    expect(existsSync(log)).toBe(false);
  });

  test("the counting adapter does run the scorer when the evidence allows a rescore", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const log = join(project.dir, "assess-calls.log");
    project.writeConfig({ adapter: { module: COUNTING_MODULE, export: "createAdapter", options: { log } } });
    expect((await project.cli(rescoreArgs(original))).code).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("assess\n");
  });

  test("an adapter module that cannot be loaded does not hide the protocol; the refusal is the protocol's (exit 10)", async () => {
    const { project, id } = lockedProject();
    project.writeConfig({ adapter: { module: "./nowhere.ts" } });
    const before = storeBytes(project);

    const result = await project.cli(rescoreArgs(id));

    expect(result.code).toBe(10);
    expect(result.stderr).toContain(`stated in the assessment's settings.protocol: ${REASON}`);
    expect(result.stderr).not.toContain("cannot find the adapter module");
    expect(storeBytes(project).equals(before)).toBe(true);

    const json = await project.cli(rescoreArgs(id, "--json"));
    expect(json.code).toBe(10);
    expect(JSON.stringify(JSON.parse(json.stderr))).toContain(REASON);
  });

  test("an invalid adapter module does not hide the protocol of a locked basis (exit 10), and is exit 4 for an unlocked one", async () => {
    const { project, id } = lockedProject();
    project.writeConfig({ adapter: { module: FUTURE_CONTRACT_MODULE } });
    const locked = await project.cli(rescoreArgs(id));
    expect(locked.code).toBe(10);
    expect(locked.stderr).toContain(`stated in the assessment's settings.protocol: ${REASON}`);

    const open = cli.create();
    const { original } = await imported(open);
    open.writeConfig({ adapter: { module: FUTURE_CONTRACT_MODULE } });
    const unlocked = await open.cli(rescoreArgs(original));
    expect(unlocked.code).toBe(4);
    expect(unlocked.stderr).toContain("contract");
  });

  test("a failure while looking at the evidence leaves the adapter's load failure to be reported", () => {
    const loadFailure = new Error("the adapter module is not loadable");
    const unreadable = {
      checkAccess() {
        throw new Error("the store cannot be read");
      },
    } as unknown as Store;
    expect(
      loadFailureOrRefusal(unreadable, `assessment:sha256:${"0".repeat(64)}` as never, loadFailure),
    ).toBe(loadFailure);
  });

  test("an evidence that states no protocol still reports the adapter's own fault: exit 4 for no assess, and for a module that cannot be loaded", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    project.writeConfig({ adapter: NOT_OFFERED });
    const notOffered = await project.cli(rescoreArgs(original));
    expect(notOffered.code).toBe(4);
    expect(notOffered.stderr).toContain("does not offer assess");

    project.writeConfig({ adapter: { module: "./nowhere.ts" } });
    const unloadable = await project.cli(rescoreArgs(original));
    expect(unloadable.code).toBe(4);
    expect(unloadable.stderr).toContain("cannot find the adapter module");
  });

  test("an assessment that is not stored is exit 8 whatever the adapter, and a restricted project is exit 6 first", async () => {
    const { project, id } = lockedProject();
    const unknown = `assessment:sha256:${"0".repeat(64)}`;
    for (const adapter of [NOT_OFFERED, { module: "./nowhere.ts" }]) {
      project.writeConfig({ adapter });
      const result = await project.cli(rescoreArgs(unknown));
      expect(result.code).toBe(8);
    }
    expect((await project.cli(["restrict", "--reason", "contains a private cohort"])).code).toBe(0);
    const before = storeBytes(project);
    for (const adapter of [NOT_OFFERED, { module: "./nowhere.ts" }]) {
      project.writeConfig({ adapter });
      const result = await project.cli(rescoreArgs(id));
      expect(result.code).toBe(6);
      expect(result.stderr).toContain("contains a private cohort");
    }
    expect(storeBytes(project).equals(before)).toBe(true);
  });

  test("a restricted project and an unknown assessment together are exit 6: access is judged before the lookup", async () => {
    const { project } = lockedProject();
    expect((await project.cli(["restrict", "--reason", "contains a private cohort"])).code).toBe(0);
    const before = storeBytes(project);
    const result = await project.cli(rescoreArgs(`assessment:sha256:${"0".repeat(64)}`));
    expect(result.code).toBe(6);
    expect(result.stderr).toContain("contains a private cohort");
    expect(storeBytes(project).equals(before)).toBe(true);
  });
});

describe("a restricted project", () => {
  test("is refused with exit 6 before the adapter is loaded or any evidence is read, and nothing is written", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    expect((await project.cli(["restrict", "--reason", "contains a private cohort"])).code).toBe(0);
    const before = readFileSync(project.storePath);
    // An adapter module that cannot be loaded would be exit 4 if the command got that far.
    project.writeConfig({ adapter: { module: "./nowhere.ts" } });

    const result = await project.cli(rescoreArgs(original));

    expect(result.code).toBe(6);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("contains a private cohort");
    expect(readFileSync(project.storePath).equals(before)).toBe(true);

    // Lifted, the same command runs again.
    project.writeConfig();
    expect((await project.cli(["unrestrict"])).code).toBe(0);
    expect((await project.cli(rescoreArgs(original))).code).toBe(0);
  });
});

describe("a store from an older Assay", () => {
  test("is upgraded in place by a rescore that stores something, and left as it was by one that is refused", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const before = (await listing(project)).counts;
    expect((await project.cli(["restrict", "--reason", "contains a private cohort"])).code).toBe(0);
    downgradeStore(project.storePath);
    const bytes = readFileSync(project.storePath);

    // Restricted: refused with exit 6 from the file as it is, so no upgrade.
    const refused = await project.cli(rescoreArgs(original));
    expect(refused.code).toBe(6);
    expect(refused.stderr).toContain("contains a private cohort");
    expect(storeVersion(project.storePath)).toBe(1);
    expect(readFileSync(project.storePath).equals(bytes)).toBe(true);
    // So is a command line that cannot be right.
    expect((await project.cli(["rescore", original])).code).toBe(2);
    expect(storeVersion(project.storePath)).toBe(1);

    // Unrestricted (which itself upgrades), the store is made old again and a rescore upgrades it.
    expect((await project.cli(["unrestrict"])).code).toBe(0);
    downgradeStore(project.storePath);
    const done = await project.cli(rescoreArgs(original));
    expect(done.stderr).toBe("");
    expect(done.code).toBe(0);
    expect(storeVersion(project.storePath)).toBe(2);
    const after = await listing(project);
    expect(after.assessments.map((a) => a.label).sort()).toEqual(["corrected", "original"]);
    expect(after.counts.assessment.identities).toBe(before.assessment.identities + 1);
  });
});

describe("an adapter that can spend, and one that would send evidence away", () => {
  const judgeArgs = (id: string, ...rest: string[]) => [
    "rescore",
    id,
    "--label",
    "judged",
    "--evaluator",
    "synthetic-judge",
    ...rest,
  ];

  async function withJudge(options: Record<string, unknown> = {}) {
    const project = cli.create();
    const { original } = await imported(project);
    project.writeConfig({ adapter: { module: JUDGE_MODULE, export: "createAdapter", options } });
    return { project, original };
  }

  test("without authorization it is refused, and the reason says why and what to pass", async () => {
    const { project, original } = await withJudge();
    const counts = (await listing(project)).counts;
    const result = await project.cli(judgeArgs(original));
    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    expect(result.stderr).toStartWith("assay: rescore refused, 1 reason:\n");
    expect(result.stderr).toContain(
      "spend_authorization: rescore can spend money and was not explicitly authorized to",
    );
    expect(result.stderr).toContain(
      "pass --authorize-spend (and --spend-cap <usd>) only if you mean to spend money",
    );
    expect((await listing(project)).counts).toEqual(counts);
  });

  test("a cap alone is not authorization", async () => {
    const { project, original } = await withJudge();
    const result = await project.cli(judgeArgs(original, "--spend-cap", "5"));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("a cap does not authorize spending");
  });

  test("an adapter that cannot honor a cap is refused even when spending is authorized, and every reason is given together", async () => {
    const { project, original } = await withJudge({ spendControl: "unsupported" });
    const unauthorized = await project.cli(judgeArgs(original));
    expect(unauthorized.code).toBe(10);
    expect(unauthorized.stderr).toStartWith("assay: rescore refused, 2 reasons:\n");
    expect(unauthorized.stderr).toContain("spend_authorization:");
    expect(unauthorized.stderr).toContain(
      "spend_control: rescore can spend money but the project's spend control is not supported by the adapter",
    );

    const authorized = await project.cli(judgeArgs(original, "--authorize-spend", "--spend-cap", "1"));
    expect(authorized.code).toBe(10);
    expect(authorized.stderr).toStartWith("assay: rescore refused, 1 reason:\n");
    expect(authorized.stderr).toContain("spend_control:");
    expect(authorized.stderr).not.toContain("spend_authorization:");
  });

  test("a hosted destination is refused with its reason until the project opts in, then allowed, and refused again once the opt-in is withdrawn", async () => {
    const { project, original } = await withJudge({ destination: { kind: "hosted", name: "cloud-judge" } });
    const result = await project.cli(judgeArgs(original, "--authorize-spend", "--spend-cap", "1"));
    expect(result.code).toBe(10);
    expect(result.stderr).toContain(
      'destination_opt_in: rescore would send evidence to hosted destination "cloud-judge", which this project has not enabled',
    );
    expect(result.stderr).toContain("hosted destinations are off by default");
    expect(result.stderr).toContain("`assay destination enable cloud-judge` opts this project in");
    expect((await listing(project)).assessments.map((a) => a.label)).toEqual(["original"]);

    // Both together: the hosted refusal and the missing authorization are one message.
    const both = await project.cli(judgeArgs(original));
    expect(both.stderr).toStartWith("assay: rescore refused, 2 reasons:\n");

    // The project's opt-in, held in the store, is what the gate reads.
    expect((await project.cli(["destination", "enable", "cloud-judge"])).code).toBe(0);
    const allowed = await project.cli(judgeArgs(original, "--authorize-spend", "--spend-cap", "1"));
    expect(allowed.code).toBe(0);
    expect(allowed.stdout).toContain('hosted "cloud-judge" (opted in)');
    expect((await listing(project)).assessments.map((a) => a.label)).toEqual(["original", "judged"]);

    // Withdrawing the opt-in refuses the next attempt, even for a result already stored.
    expect((await project.cli(["destination", "disable", "cloud-judge"])).code).toBe(0);
    const again = await project.cli(judgeArgs(original, "--authorize-spend", "--spend-cap", "1"));
    expect(again.code).toBe(10);
    expect(again.stderr).toContain("destination_opt_in:");
  });

  test("authorized with a cap, it runs, and the model, prompt, usage, and authorization are recorded and shown", async () => {
    const { project, original } = await withJudge();
    const result = await project.cli(judgeArgs(original, "--authorize-spend", "--spend-cap", "0.5"));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`evaluator synthetic-judge revision 1 (ai); model ${SYNTHETIC_MODEL}`);
    expect(result.stdout).toContain("spend: authorized, cap $0.5000");
    const cost = (6 * SYNTHETIC_RATE_USD).toFixed(4);
    expect(result.stdout).toMatch(
      new RegExp(`usage: 6 calls; tokens in \\d+, out 48; cost \\$${cost} billed`),
    );

    const json = (
      await project.cli(judgeArgs(original, "--authorize-spend", "--spend-cap", "0.5", "--json"))
    ).json<RescoreJson>();
    expect(json.status).toBe("already_present");
    expect(json.operation.spend).toEqual({ state: "authorized", control: "supported", capUsd: 0.5 });
    expect(json.operation.usage).toMatchObject({ calls: 6, cost: { basis: "billed" } });
    expect(json.assessment.evaluator).toMatchObject({ kind: "ai", model: SYNTHETIC_MODEL });
  });

  test("a cap the judge would exceed is the adapter's refusal: exit 10, nothing stored", async () => {
    const { project, original } = await withJudge();
    const counts = (await listing(project)).counts;
    const result = await project.cli(judgeArgs(original, "--authorize-spend", "--spend-cap", "0.001"));
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("assessment refused by the adapter: the judge would cost");
    expect((await listing(project)).counts).toEqual(counts);
  });

  test("an evaluator the adapter does not offer is its refusal, with its reason", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const result = await project.cli(["rescore", original, "--label", "x", "--evaluator", "gates@9"]);
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("the reference adapter offers evaluator gates@4, not gates@9");
  });
});

describe("a fault in the adapter", () => {
  async function withFault(fault: string) {
    const project = cli.create();
    const { original } = await imported(project);
    project.writeConfig({
      adapter: { module: FAILING_ASSESS_MODULE, export: "createAdapter", options: { fault } },
    });
    return { project, original };
  }

  test("an adapter whose scorer throws is exit 4, and nothing is stored", async () => {
    const { project, original } = await withFault("throws");
    const counts = (await listing(project)).counts;
    const result = await project.cli(rescoreArgs(original));
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('the adapter "reference" failed while assessing: the scorer crashed');
    expect((await listing(project)).counts).toEqual(counts);
  });

  test("records that are not a new assessment are exit 4, and every problem is listed", async () => {
    const { project, original } = await withFault("invalid");
    const result = await project.cli(rescoreArgs(original));
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("returned an assessment Assay cannot accept (1 problem):");
    expect(result.stderr).toContain("- expected exactly one assessment, found 0");
  });

  test("an adapter that offers no assess is exit 4 and says so", async () => {
    const { project, original } = await withFault("not-offered");
    const result = await project.cli(rescoreArgs(original));
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("does not offer assess");
  });
});

describe("an assessment identity that is already taken", () => {
  test("the same label for a different result is refused, never stored as a second version", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    expect((await project.cli(rescoreArgs(original))).code).toBe(0);
    const counts = (await listing(project)).counts;
    // The same label and scorer with other settings is another result under the same identity.
    const result = await project.cli(rescoreArgs(original, "--settings", '{"expectationRevision":"v2"}'));
    expect(result.code).toBe(10);
    expect(result.stderr).toContain("already exists with different content");
    expect(result.stderr).toContain("use another --label");
    // The revision was named, so the clash was found before the adapter was dispatched.
    expect(result.stderr).toContain("The adapter was not run");
    expect((await listing(project)).counts).toEqual(counts);
  });

  test("found only after a scorer that cannot spend ran, the hint does not say it was not run", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    expect((await project.cli(rescoreArgs(original))).code).toBe(0);
    const counts = (await listing(project)).counts;
    // No revision is named, so the scorer itself says which identity it makes, after it ran. It reports no usage.
    const result = await project.cli([
      "rescore",
      original,
      "--label",
      "corrected",
      "--evaluator",
      "gates",
      "--settings",
      '{"expectationRevision":"v2"}',
      "--json",
    ]);
    expect(result.code).toBe(10);
    const error = JSON.parse(result.stderr).error;
    expect(error.message).toContain("already exists with different content");
    expect(error.hint).toContain("The adapter had already run");
    expect(error.hint).not.toContain("was not run");
    expect(error.usage).toBeUndefined();
    expect((await listing(project)).counts).toEqual(counts);
  });
});

describe("money spent for a result that could not be stored", () => {
  async function withJudge(options: Record<string, unknown> = {}) {
    const project = cli.create();
    const { original } = await imported(project);
    project.writeConfig({ adapter: { module: JUDGE_MODULE, export: "createAdapter", options } });
    return { project, original };
  }
  const judge = (id: string, evaluator: string, settings: string, ...rest: string[]) => [
    "rescore",
    id,
    "--label",
    "judged",
    "--evaluator",
    evaluator,
    "--settings",
    settings,
    "--authorize-spend",
    "--spend-cap",
    "0.5",
    ...rest,
  ];

  test("an identity found taken after the judge ran says what was spent, in text and in --json", async () => {
    const { project, original } = await withJudge();
    expect((await project.cli(judge(original, "synthetic-judge", '{"rubric":"v1"}'))).code).toBe(0);
    const counts = (await listing(project)).counts;

    const text = await project.cli(judge(original, "synthetic-judge", '{"rubric":"v2"}'));
    expect(text.code).toBe(10);
    expect(text.stderr).toContain("already exists with different content");
    expect(text.stderr).toMatch(
      /usage was incurred but nothing was stored: 6 calls; .*cost \$0\.0024 billed/,
    );

    const json = await project.cli(judge(original, "synthetic-judge", '{"rubric":"v2"}', "--json"));
    expect(json.code).toBe(10);
    expect(JSON.parse(json.stderr)).toMatchObject({
      error: { code: 10, usage: { calls: 6, cost: { basis: "billed", usd: 6 * SYNTHETIC_RATE_USD } } },
    });
    expect((await listing(project)).counts).toEqual(counts);
  });

  test("when the revision is named the clash is found before the judge runs, and nothing was spent", async () => {
    const { project, original } = await withJudge();
    expect((await project.cli(judge(original, "synthetic-judge@1", '{"rubric":"v1"}'))).code).toBe(0);
    const result = await project.cli(judge(original, "synthetic-judge@1", '{"rubric":"v2"}', "--json"));
    expect(result.code).toBe(10);
    const error = JSON.parse(result.stderr).error;
    expect(error.message).toContain("already exists with different content");
    expect(error.hint).toContain("The adapter was not run");
    expect(error.usage).toBeUndefined();
  });

  test("an invalid output from a judge that already spent says what was spent", async () => {
    const { project, original } = await withJudge({ fault: "invalid-output" });
    const counts = (await listing(project)).counts;
    const text = await project.cli(judge(original, "synthetic-judge", "{}"));
    expect(text.code).toBe(4);
    expect(text.stderr).toContain("returned an assessment Assay cannot accept");
    expect(text.stderr).toMatch(/usage was incurred but nothing was stored: 6 calls/);
    const json = await project.cli(judge(original, "synthetic-judge", "{}", "--json"));
    expect(JSON.parse(json.stderr).error.usage).toMatchObject({ calls: 6 });
    expect((await listing(project)).counts).toEqual(counts);
  });
});

describe("the evaluator named on the command line", () => {
  test("a scoped id without a revision reaches the adapter whole, and with a revision splits at the last @", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const bare = await project.cli(["rescore", original, "--label", "x", "--evaluator", "@acme/judge"]);
    expect(bare.code).toBe(10);
    expect(bare.stderr).toContain("not @acme/judge@(current)");
    const revised = await project.cli(["rescore", original, "--label", "x", "--evaluator", "@acme/judge@3"]);
    expect(revised.code).toBe(10);
    expect(revised.stderr).toContain("not @acme/judge@3");
  });

  test("a malformed one is a usage error that shows the accepted forms", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    const result = await project.cli(["rescore", original, "--label", "x", "--evaluator", "@acme/judge@"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("@<scope>/<name>@<revision>");
  });
});

describe("an adapter that is not a plain object", () => {
  test("is rescored through the guard with its prototype methods and getters intact", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    project.writeConfig({ adapter: { module: CLASS_MODULE, export: "createAdapter" } });
    const result = await project.cli(rescoreArgs(original, "--json"));
    expect(result.code).toBe(0);
    expect(result.json<RescoreJson>().adapter.name).toBe("class-based");
    expect(result.json<RescoreJson>().assessment.evaluator).toMatchObject({ id: "gates", revision: "4" });
  });

  test("an adapter written as a frozen object is rescored too: the guard does not need its properties to be changeable", async () => {
    const project = cli.create();
    const { original } = await imported(project);
    project.writeConfig({ adapter: { module: FROZEN_MODULE, export: "createAdapter" } });
    const result = await project.cli(rescoreArgs(original, "--json"));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.json<RescoreJson>().adapter.name).toBe("frozen-object");
    expect(result.json<RescoreJson>().assessment.evaluator).toMatchObject({ id: "gates", revision: "4" });
  });
});
