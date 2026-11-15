import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { RunReport } from "@assay/inspect";
import type { EvidenceBundle } from "@assay/export";
import { openStore } from "@assay/store";
import { legacyRun, multiArmLiveRun, reviewedRun } from "@assay/testing";
import type { BuiltRun } from "@assay/testing";
import type { ExportView } from "../src/format-export";
import { useCli } from "./support/harness";
import type { TestProject } from "./support/harness";

// `assay export` driven through the CLI against a real store in a temp directory: what a bundle
// holds, what it says about artifacts, who may export where, and that a hosted destination sends
// nothing.

const cli = useCli();

async function imported(project: TestProject, built: { location: string }): Promise<void> {
  const result = await project.cli(["import", built.location]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
}

const readBundle = (path: string): EvidenceBundle => JSON.parse(readFileSync(path, "utf8")) as EvidenceBundle;
const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** A path for a bundle in a fresh directory that is not inside any repository. */
const bundlePath = (project: TestProject, name = "evidence.json"): string =>
  join(project.directory(), "out", name);

async function exported(project: TestProject, built: BuiltRun, to: string, ...rest: string[]) {
  const result = await project.cli(["export", "--run", built.runId, "--to", to, "--json", ...rest]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result.json<ExportView>();
}

describe("exporting an unrestricted project", () => {
  test("keeps the relationships, not only the aggregates, and the bundle's records import into an empty store", async () => {
    const project = cli.create();
    const built = reviewedRun(project.runs);
    await imported(project, built);
    const to = bundlePath(project);

    const view = await exported(project, built, to);
    const bundle = readBundle(to);

    // The run, its observations, both populations with their members, and what supersedes what.
    const kinds = new Set(bundle.records.map((r) => r.kind));
    expect([...kinds].sort()).toEqual([
      "artifact",
      "assessment",
      "evaluation",
      "observation",
      "run",
      "source",
    ]);
    expect(view.records.byKind.observation).toBe(
      bundle.records.filter((r) => r.kind === "observation").length,
    );
    const relations = new Set(bundle.relations.map((r) => r.relation));
    for (const relation of ["member", "supersedes", "output", "observation", "source"]) {
      expect(relations.has(relation as never), relation).toBe(true);
    }
    expect(view.relations.byRelation.supersedes).toBeGreaterThan(0);
    expect(view.assessments.map((a) => `${a.label}/${a.armId}`).sort()).toEqual([
      "original/A0-base",
      "original/A3-compact",
      "reviewed-1/A0-base",
      "reviewed-1/A3-compact",
    ]);
    const reviewed = view.assessments.find((a) => a.label === "reviewed-1" && a.armId === "A3-compact");
    expect(reviewed?.members.total).toBe(10);
    expect(reviewed?.members.amended).toBe(10);
    const reviewedA0 = view.assessments.find((a) => a.label === "reviewed-1" && a.armId === "A0-base");
    expect(reviewedA0?.members.amended).toBeGreaterThan(0);
    expect(reviewedA0?.members.carriedForward).toBeGreaterThan(0);
    expect(reviewedA0?.supersedes).not.toBeNull();
    expect(
      view.assessments.filter((a) => a.label === "original").every((a) => a.members.original === 10),
    ).toBe(true);

    // The bundle is a copy of the project's evidence: imported elsewhere, it is the same history.
    const elsewhere = openStore({ project: "demo", path: join(project.directory(), "other.sqlite") });
    try {
      const report = elsewhere.importRecords(bundle.records.map((r) => r.record));
      expect(report.conflicts).toBe(0);
      expect(report.stored).toBe(bundle.records.length);
      const mine = openStore({ project: "demo", path: project.storePath });
      try {
        expect(elsewhere.counts()).toEqual(mine.counts());
      } finally {
        mine.close();
      }
    } finally {
      elsewhere.close();
    }
  });

  test("is the same bytes every time for the same selection of the same store, and is owner-only", async () => {
    const project = cli.create();
    const built = reviewedRun(project.runs);
    await imported(project, built);
    const first = bundlePath(project, "one.json");
    const second = bundlePath(project, "two.json");

    const a = await exported(project, built, first);
    const b = await exported(project, built, second);

    expect(sha(first)).toBe(sha(second));
    expect(a.digest).toBe(b.digest);
    expect(a.destination.bytes).toBe(statSync(first).size);
    if (process.platform !== "win32") expect(statSync(first).mode & 0o777).toBe(0o600);
    // Nothing else was left beside it (no temporary file).
    expect(readdirSync(join(first, ".."))).toEqual(["one.json"]);
    // Exporting changes nothing in the store.
    const listing = (await project.cli(["list", "--json"])).stdout;
    await exported(project, built, bundlePath(project, "three.json"));
    expect((await project.cli(["list", "--json"])).stdout).toBe(listing);
  });

  test("names what it holds in text, and says it is not self-contained when it names artifacts", async () => {
    const project = cli.create();
    const built = reviewedRun(project.runs);
    await imported(project, built);
    const to = bundlePath(project);

    const result = await project.cli(["export", "--run", built.runId, "--to", to]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`exported project demo to ${to}`);
    expect(result.stdout).toContain("IN THE BUNDLE");
    expect(result.stdout).toContain("assessments  4");
    expect(result.stdout).toContain("members 10: original 0, amended 10, carried forward 0");
    expect(result.stdout).toContain("supersedes assessment:sha256:");
    expect(result.stdout).toContain("ARTIFACTS (20 named; their bytes are NOT included)");
    expect(result.stdout).toContain("NOT SELF-CONTAINED");
    expect(result.stdout).toContain("referenced 20");
  });

  test("selects an assessment, an observation, or everything, each with what it stands on", async () => {
    const project = cli.create();
    const built = reviewedRun(project.runs);
    await imported(project, built);
    const listing = (await project.cli(["list", "--json"])).json<{
      assessments: { id: string; label: string; armId: string }[];
    }>();
    const target = listing.assessments.find((a) => a.label === "original" && a.armId === "A0-base");
    if (target === undefined) throw new Error("no assessment");

    // An assessment, by a short prefix of its id: its arm's evidence and not the other arm's.
    const one = bundlePath(project, "assessment.json");
    const result = await project.cli([
      "export",
      "--assessment",
      target.id.slice(0, "assessment:sha256:".length + 12),
      "--to",
      one,
      "--json",
    ]);
    expect(result.code).toBe(0);
    const bundle = readBundle(one);
    expect(bundle.selection.assessments).toEqual([target.id as never]);
    const observed = bundle.records.flatMap((r) =>
      r.record.kind === "observation" && r.record.key.scheme === "native" ? [r.record.key.armId] : [],
    );
    expect(new Set(observed)).toEqual(new Set(["A0-base"]));
    expect(bundle.records.some((r) => r.kind === "run")).toBe(true);

    // An observation, by the id `show --trials --json` prints.
    const run = (await project.cli(["show", built.runId, "--trials", "--json"])).json<RunReport>();
    const trial = run.trials[0];
    if (trial === undefined) throw new Error("no trials");
    const obs = bundlePath(project, "observation.json");
    expect((await project.cli(["export", "--observation", trial.id, "--to", obs])).code).toBe(0);
    const single = readBundle(obs);
    expect(single.selection.observations).toEqual([trial.id]);
    expect(single.records.filter((r) => r.kind === "observation").length).toBeGreaterThanOrEqual(1);
    expect(single.records.some((r) => r.kind === "run")).toBe(true);

    // Everything.
    const all = bundlePath(project, "all.json");
    expect((await project.cli(["export", "--all", "--to", all])).code).toBe(0);
    expect(readBundle(all).selection.all).toBe(true);
    expect(readBundle(all).records.length).toBeGreaterThan(bundle.records.length);
  });

  test("a source that saved no artifacts gives a bundle that says it is self-contained", async () => {
    const project = cli.create();
    const built = legacyRun(project.runs);
    await imported(project, built);
    const to = bundlePath(project);
    const result = await project.cli(["export", "--all", "--to", to, "--json"]);
    expect(result.code).toBe(0);
    expect(result.json<ExportView>()).toMatchObject({ selfContained: true, artifacts: { total: 0 } });
    const text = await project.cli(["export", "--all", "--to", bundlePath(project)]);
    expect(text.stdout).toContain("SELF-CONTAINED: the records name no artifact");
    expect(text.stdout).not.toContain("NOT SELF-CONTAINED");
  });
});

describe("what a bundle says about artifacts", () => {
  test("reports the ones that are referenced, changed, missing, or unreadable, and is never self-contained", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const run = (await project.cli(["show", built.runId, "--artifacts", "--json"])).json<RunReport>();
    const [gone, changed, locked] = run.artifacts.entries;
    if (gone === undefined || changed === undefined || locked === undefined) throw new Error("no artifacts");
    rmSync(join(built.location, gone.locator));
    appendFileSync(join(built.location, changed.locator), " edited later");
    chmodSync(join(built.location, locked.locator), 0o000);
    try {
      const to = bundlePath(project);
      const result = await project.cli(["export", "--run", built.runId, "--to", to, "--json"]);
      expect(result.code).toBe(0);
      const view = result.json<ExportView>();
      expect(view.selfContained).toBe(false);
      expect(view.artifacts).toMatchObject({
        total: 30,
        bytes: "not_included",
        unavailable: 3,
        byAvailability: { referenced: 27, missing: 1, changed: 1, unverifiable: 1, captured: 0, deleted: 0 },
      });
      const stateOf = (id: string) => view.artifacts.entries.find((e) => e.id === id)?.availability;
      expect(stateOf(gone.id)).toBe("missing");
      expect(stateOf(changed.id)).toBe("changed");
      expect(stateOf(locked.id)).toBe("unverifiable");
      expect(readBundle(to).completeness.selfContained).toBe(false);
      expect(readBundle(to).artifacts.every((a) => a.bytes === "not_included")).toBe(true);

      const text = await project.cli(["export", "--run", built.runId, "--to", bundlePath(project)]);
      expect(text.stdout).toContain(
        "NOT SELF-CONTAINED: 30 artifacts named by the records, none of them included",
      );
      expect(text.stdout).toContain("3 cannot be had as recorded");
      expect(text.stdout).toContain(`missing      ${gone.name}`);
      expect(text.stdout).toContain(`changed      ${changed.name}`);
      expect(text.stdout).toContain(`unverifiable ${locked.name}`);
    } finally {
      chmodSync(join(built.location, locked.locator), 0o644);
    }
  });
});

describe("who may export, and where", () => {
  test("a restricted project is refused with the stored reason, to a file or to a hosted destination, and nothing is written", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const reason = "held-out material belongs to its owner";
    expect((await project.cli(["restrict", "--reason", reason])).code).toBe(0);
    const to = bundlePath(project);

    const local = await project.cli(["export", "--run", built.runId, "--to", to]);
    expect(local.code).toBe(6);
    expect(local.stdout).toBe("");
    expect(local.stderr).toContain("access-restricted");
    expect(local.stderr).toContain(reason);
    expect(local.stderr).toContain("evidence is not exported while the project is restricted");
    expect(existsSync(join(to, ".."))).toBe(false);

    // Naming something that is not stored is still the restriction's refusal: nothing was read.
    const unknown = await project.cli(["export", "--run", "nope", "--to", to]);
    expect(unknown.code).toBe(6);

    const hosted = await project.cli(["export", "--all", "--hosted", "archive"]);
    expect(hosted.code).toBe(6);
    expect(hosted.stderr).toStartWith("assay: export refused, 2 reasons:\n");
    expect(hosted.stderr).toContain(
      `permission: export is not permitted: the project is access-restricted: ${reason}`,
    );
    expect(hosted.stderr).toContain("destination_opt_in:");
    const json = await project.cli(["export", "--all", "--hosted", "archive", "--json"]);
    expect(json.code).toBe(6);
    expect((JSON.parse(json.stderr) as { error: { code: number } }).error.code).toBe(6);

    // Lifting the restriction lets the same export through.
    expect((await project.cli(["unrestrict"])).code).toBe(0);
    expect((await project.cli(["export", "--run", built.runId, "--to", to])).code).toBe(0);
    expect(existsSync(to)).toBe(true);
  });

  test("a path inside a repository is refused unless chosen on purpose, and an existing file is not replaced unless asked", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const repository = join(project.directory(), "work-tree");
    mkdirSync(join(repository, ".git"), { recursive: true });
    const inside = join(repository, "notes", "evidence.json");

    const refused = await project.cli(["export", "--run", built.runId, "--to", inside]);
    expect(refused.code).toBe(10);
    expect(refused.stderr).toContain("is inside");
    expect(refused.stderr).toContain("--allow-inside-repository");
    expect(existsSync(join(repository, "notes"))).toBe(false);

    // A relative path is resolved from the working directory, so it is judged the same way.
    const relative = await project.cli(
      ["export", "--run", built.runId, "--to", "evidence.json", "--config", project.configPath],
      { cwd: repository },
    );
    expect(relative.code).toBe(10);
    expect(existsSync(join(repository, "evidence.json"))).toBe(false);

    const chosen = await project.cli([
      "export",
      "--run",
      built.runId,
      "--to",
      inside,
      "--allow-inside-repository",
    ]);
    expect(chosen.code).toBe(0);
    expect(existsSync(inside)).toBe(true);

    const to = bundlePath(project);
    expect((await project.cli(["export", "--run", built.runId, "--to", to])).code).toBe(0);
    writeFileSync(to, "mine");
    const exists = await project.cli(["export", "--run", built.runId, "--to", to]);
    expect(exists.code).toBe(10);
    expect(exists.stderr).toContain("a file is already there");
    expect(readFileSync(to, "utf8")).toBe("mine");
    expect((await project.cli(["export", "--run", built.runId, "--to", to, "--overwrite"])).code).toBe(0);
    expect(readBundle(to).format).toBe("assay-evidence-bundle");
  });

  test("resolves a relative path from the working directory", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const out = project.directory();
    const result = await project.cli(
      ["export", "--run", built.runId, "--to", "here.json", "--config", project.configPath],
      { cwd: out },
    );
    expect(result.code).toBe(0);
    expect(existsSync(join(out, "here.json"))).toBe(true);
  });
});

describe("a hosted destination", () => {
  test("is refused, with the gate's reason, until the project enables it, which is off by default", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const before = (await project.cli(["list", "--json"])).stdout;

    const refused = await project.cli(["export", "--all", "--hosted", "archive"]);

    expect(refused.code).toBe(10);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toStartWith("assay: export refused, 1 reason:\n");
    expect(refused.stderr).toContain(
      'destination_opt_in: export would send evidence to hosted destination "archive", which this project has not enabled',
    );
    expect(refused.stderr).toContain("`assay destination enable archive`");
    expect(refused.stderr).toContain("nothing was read or sent");

    // Another destination's opt-in is not this one's.
    expect((await project.cli(["destination", "enable", "elsewhere"])).code).toBe(0);
    expect((await project.cli(["export", "--all", "--hosted", "archive"])).code).toBe(10);
    expect((await project.cli(["list", "--json"])).json<{ controls: unknown }>().controls).toMatchObject({
      hostedDestinations: [{ destination: "elsewhere" }],
    });
    expect(before).toContain('"hostedDestinations": []');
  });

  test("when enabled, still reports that no hosted transport exists and sends nothing", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    expect((await project.cli(["destination", "enable", "archive", "--reason", "owner agreed"])).code).toBe(
      0,
    );
    const out = project.directory();

    const result = await project.cli(
      ["export", "--all", "--hosted", "archive", "--config", project.configPath],
      { cwd: out },
    );

    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("not implemented: no hosted transport exists");
    expect(result.stderr).toContain('nothing was sent to "archive"');
    expect(result.stderr).toContain("Export to a local file with --to");
    expect(readdirSync(out)).toEqual([]);
    const json = await project.cli(["export", "--all", "--hosted", "archive", "--json"]);
    expect(JSON.parse(json.stderr)).toEqual({
      error: {
        code: 10,
        message: expect.stringContaining("no hosted transport exists"),
        hint: expect.any(String),
        destination: "archive",
        implemented: false,
      },
    });

    // Withdrawing the opt-in turns the refusal back into the gate's.
    expect((await project.cli(["destination", "disable", "archive"])).code).toBe(0);
    const again = await project.cli(["export", "--all", "--hosted", "archive"]);
    expect(again.stderr).toContain("destination_opt_in:");
  });
});

describe("the command line", () => {
  test("needs a selection and exactly one destination, and names what it cannot find", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const to = bundlePath(project);
    const listing = (await project.cli(["list", "--json"])).json<{ assessments: { id: string }[] }>();

    const nothing = await project.cli(["export", "--to", to]);
    expect(nothing.code).toBe(2);
    expect(nothing.stderr).toContain("export needs something to export");

    for (const args of [
      ["export", "--all"],
      ["export", "--all", "--to", to, "--hosted", "archive"],
    ]) {
      const result = await project.cli(args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr).toContain("exactly one destination");
    }
    expect((await project.cli(["export", "--all", "--hosted", "  "])).code).toBe(2);
    expect((await project.cli(["export", "--all", "--hosted", "archive", "--overwrite"])).code).toBe(2);
    expect((await project.cli(["export", "--all", "--to", to, "--arm", "x"])).code).toBe(2);
    expect((await project.cli(["export", "positional", "--all", "--to", to])).code).toBe(2);

    const unknown = await project.cli(["export", "--run", "no-such-run", "--to", to]);
    expect(unknown.code).toBe(8);
    const wrongKind = await project.cli([
      "export",
      "--run",
      listing.assessments[0]?.id as string,
      "--to",
      to,
    ]);
    expect(wrongKind.code).toBe(2);
    expect(wrongKind.stderr).toContain("names an assessment, not a run");
    const asAssessment = await project.cli(["export", "--assessment", built.runId, "--to", to]);
    expect(asAssessment.code).toBe(2);
    expect((await project.cli(["export", "--observation", "obs", "--to", to])).code).toBe(2);
    expect((await project.cli(["export", "--observation", "observation:sha256:0000", "--to", to])).code).toBe(
      8,
    );
    expect(existsSync(join(to, ".."))).toBe(false);
  });

  test("with no store there is nothing to export, and none is created", async () => {
    const project = cli.create();
    const result = await project.cli(["export", "--all", "--to", bundlePath(project)]);
    expect(result.code).toBe(8);
    expect(result.stderr).toContain("nothing to export");
    expect(existsSync(project.storePath)).toBe(false);
  });
});
