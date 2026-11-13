import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ProjectListing, RunReport } from "@assay/inspect";
import {
  alterSource,
  copySource,
  legacyRun,
  multiArmLiveRun,
  writeFrameworkRun,
  writeUnsupportedVersionRun,
} from "@assay/testing";
import { DAMAGED_MODULE, FACTORY_MODULE, FUTURE_CONTRACT_MODULE, useCli } from "./support/harness";
import type { TestProject } from "./support/harness";

// `assay import`: a source goes through the project's adapter into the store, and what happens on a
// repeat, a copy, an altered copy, a bad source, and a bad adapter is visible and has its own exit code.

const cli = useCli();

interface ImportJson {
  readonly stored: number;
  readonly unchanged: number;
  readonly conflicts: number;
  readonly noop: boolean;
  readonly adapter: { readonly name: string };
  readonly conflictList: readonly { readonly kind: string; readonly label: string }[];
}

const listing = async (project: TestProject): Promise<ProjectListing> =>
  (await project.cli(["list", "--json"])).json<ProjectListing>();

describe("importing a source", () => {
  test("stores it and reports counts by kind", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    const result = await project.cli(["import", built.location]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("stored 95, unchanged 0, conflicts 0 (of 95 records)");
    expect(result.stdout).toMatch(/observation +stored 30/);

    const json = (await project.cli(["import", built.location, "--json"])).json<ImportJson>();
    expect(json).toMatchObject({ stored: 0, unchanged: 95, conflicts: 0, noop: true });
  });

  test("by the name the project's configuration gives it, relative to the configuration file", async () => {
    const project = cli.create({ sources: [{ name: "alpha", location: "runs/alpha-2030-03-01" }] });
    multiArmLiveRun(project.runs);
    // From another directory entirely: the location is relative to the configuration, not to here.
    const elsewhere = project.directory();
    const result = await project.cli(["import", "alpha", "--config", project.configPath], { cwd: elsewhere });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("stored 95");
    expect(result.stdout).toContain(join(project.runs, "alpha-2030-03-01"));
  });

  test("an unknown name or path is refused and names the configured sources", async () => {
    const project = cli.create({ sources: [{ name: "alpha", location: "runs/alpha" }] });
    const result = await project.cli(["import", "beta"]);
    expect(result.code).toBe(8);
    expect(result.stderr).toContain("neither a configured source name nor an existing path");
    expect(result.stderr).toContain("configured sources: alpha");
    expect(await Bun.file(project.storePath).exists()).toBe(false);
  });

  test("an adapter factory receives the options from the configuration", async () => {
    const project = cli.create({
      adapter: { module: FACTORY_MODULE, export: "createAdapter", options: { name: "from-options" } },
    });
    const built = multiArmLiveRun(project.runs);
    const result = await project.cli(["import", built.location, "--json"]);
    expect(result.code).toBe(0);
    expect(result.json<ImportJson>().adapter.name).toBe("from-options");
  });

  test("a relative adapter module is found from the configuration file, not the working directory", async () => {
    const project = cli.create();
    // The configuration's module is a relative path to a module next to the configuration.
    writeFileSync(
      join(project.dir, "my-adapter.ts"),
      `export { default } from ${JSON.stringify(join(import.meta.dir, "support", "reference-adapter.ts"))};\n`,
    );
    project.writeConfig({ adapter: { module: "./my-adapter.ts" } });
    const built = multiArmLiveRun(project.runs);
    // Run from another directory, naming the configuration; the module still resolves from the file.
    const result = await project.cli(["import", built.location, "--config", project.configPath], {
      cwd: project.directory(),
    });
    expect(result.code).toBe(0);
  });
});

describe("importing again", () => {
  test("creates no second execution, repetition, or cost", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await project.cli(["import", built.location]);
    const before = await listing(project);
    const shownBefore = (await project.cli(["show", built.runId, "--json"])).json<RunReport>();

    const again = await project.cli(["import", built.location]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("stored 0, unchanged 95, conflicts 0");
    expect(again.stdout).toContain("nothing new");

    const after = await listing(project);
    expect(after.counts).toEqual(before.counts);
    expect(after.runs).toHaveLength(1);
    expect(after.runs[0]?.outcomes.trials).toBe(30);
    expect(after.runs[0]?.calls).toEqual(before.runs[0]?.calls as never);
    const shownAfter = (await project.cli(["show", built.runId, "--json"])).json<RunReport>();
    expect(shownAfter.calls).toEqual(shownBefore.calls);
    expect(shownAfter.outcomes.trials).toBe(30);
  });

  test("from a second physical location is still one execution, for framework and legacy runs alike", async () => {
    const project = cli.create();
    const framework = multiArmLiveRun(project.runs);
    const legacy = legacyRun(project.runs);
    for (const built of [framework, legacy]) await project.cli(["import", built.location]);
    const before = await listing(project);

    const copies = [framework, legacy].map((built) =>
      copySource(built.location, join(project.dir, "snapshot")),
    );
    for (const copy of copies) {
      const result = await project.cli(["import", copy]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("conflicts 0");
      expect(result.stdout).toContain("already stored; new location recorded");
      expect(result.stdout).not.toContain("nothing new");
    }
    const repeat = await project.cli(["import", copies[0] as string, "--json"]);
    expect(repeat.json<ImportJson>()).toMatchObject({ stored: 0, conflicts: 0, noop: true });
    const after = await listing(project);
    expect(after.counts).toEqual(before.counts);
    expect(after.runs).toHaveLength(2);
    expect(after.sources).toHaveLength(2);
    expect(after.sources.map((s) => s.locations)).toEqual([
      [framework.location, copies[0] as string],
      [legacy.location, copies[1] as string],
    ]);

    const shown = (await project.cli(["show", framework.runId, "--json"])).json<RunReport>();
    expect(shown.locations).toEqual([framework.location, copies[0] as string]);
    expect(shown.outcomes.trials).toBe(30);
  });
});

describe("an altered copy", () => {
  test("is reported as a conflict, loudly, and both versions remain visible", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await project.cli(["import", built.location]);
    const before = (await project.cli(["show", built.runId, "--json"])).json<RunReport>();

    const altered = copySource(built.location, join(project.dir, "altered"));
    alterSource(altered);
    const result = await project.cli(["import", altered, "--json"]);
    expect(result.code).toBe(9);
    const json = result.json<ImportJson>();
    expect(json).toMatchObject({ stored: 0, unchanged: 91, conflicts: 4, noop: false });
    expect(json.conflictList.map((c) => c.kind).sort()).toEqual([
      "assessment",
      "evaluation",
      "observation",
      "source",
    ]);
    expect(json.conflictList.find((c) => c.kind === "observation")?.label).toContain("A0-base / sc-01 / 0");

    // Show names the trial and prints both versions with what differs.
    const shown = await project.cli(["show", built.runId]);
    expect(shown.stdout).toContain("CONFLICTS (4)");
    expect(shown.stdout).toMatch(
      /observation .*A0-base \/ sc-01 \/ 0: 2 stored versions; differs in error, outcome/,
    );
    expect(shown.stdout).toContain('outcome="completed"');
    expect(shown.stdout).toContain('outcome="failed"');
    expect(shown.stdout).toContain("(shown by default)");
    const after = (await project.cli(["show", built.runId, "--json", "--trials"])).json<RunReport>();
    const trial = after.conflicts.find((c) => c.kind === "observation");
    expect(trial?.versions.map((v) => v.fields.outcome)).toEqual(["completed", "failed"]);
    expect(after.trials.filter((t) => t.conflict)).toHaveLength(1);

    // The list flags it too, and the conflicting version is no extra execution, repetition, or cost.
    const listed = await project.cli(["list"]);
    expect(listed.stdout).toContain("CONFLICTS 4");
    expect(listed.stdout).toContain("CONFLICT: more than one version");
    expect(after.outcomes).toEqual(before.outcomes);
    expect(after.calls).toEqual(before.calls);
    expect((await listing(project)).runs).toHaveLength(1);
  });

  test("list and show count the same conflicts when only an artifact's bytes differ", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await project.cli(["import", built.location]);

    const altered = copySource(built.location, join(project.dir, "altered"));
    const arm = readdirSync(join(altered, "outputs"))[0] as string;
    const file = readdirSync(join(altered, "outputs", arm))[0] as string;
    writeFileSync(join(altered, "outputs", arm, file), "different bytes, nothing else changed\n");
    const result = await project.cli(["import", altered, "--json"]);
    expect(result.code).toBe(9);
    expect(result.json<ImportJson>().conflictList.map((c) => c.kind)).toContain("artifact");

    const shown = (await project.cli(["show", built.runId, "--json"])).json<RunReport>();
    const conflicts = shown.conflicts.length;
    expect(shown.conflicts.map((c) => c.kind)).toContain("artifact");
    const listed = (await listing(project)).runs;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.conflicts).toBe(conflicts);
  });

  test("a changed copy of a legacy run is a conflict too", async () => {
    const project = cli.create();
    const built = legacyRun(project.runs);
    await project.cli(["import", built.location]);
    const altered = copySource(built.location, join(project.dir, "altered"));
    alterSource(altered);
    const result = await project.cli(["import", altered]);
    expect(result.code).toBe(9);
    expect(result.stdout).toContain("CONFLICTS (2)");
    expect(result.stdout).toContain("Both versions are kept");
    expect(result.stdout).toContain("conflicts 2 (of 5 records)");
    expect((await listing(project)).runs).toHaveLength(1);
  });
});

describe("an import that fails part-way", () => {
  test("leaves nothing behind, and importing again cleanly works", async () => {
    const damaged = cli.create({
      adapter: { module: DAMAGED_MODULE, export: "createAdapter", options: { damage: true } },
    });
    const built = multiArmLiveRun(damaged.runs);

    const failed = await damaged.cli(["import", built.location]);
    expect(failed.code).toBe(4);
    expect(failed.stderr).toContain("nothing was stored");
    const empty = await listing(damaged);
    expect(Object.values(empty.counts).every((c) => c.versions === 0)).toBe(true);
    expect(empty.runs).toEqual([]);
    expect(empty.sources).toEqual([]);

    // The same source through a working adapter goes in whole.
    damaged.writeConfig({
      adapter: { module: DAMAGED_MODULE, export: "createAdapter", options: { damage: false } },
    });
    const retried = await damaged.cli(["import", built.location]);
    expect(retried.code).toBe(0);
    expect(retried.stdout).toContain("stored 95, unchanged 0, conflicts 0");
    expect((await listing(damaged)).runs[0]?.outcomes.trials).toBe(30);
  });
});

describe("refusals", () => {
  test("a source version the adapter does not read is refused, naming it, and nothing is stored", async () => {
    const project = cli.create();
    const location = writeUnsupportedVersionRun(project.runs);
    const result = await project.cli(["import", location]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain('does not read source version "2"');
    expect(result.stderr).toContain("it reads 1, legacy");
    expect(result.stdout).toBe("");
    expect((await listing(project)).runs).toEqual([]);
  });

  test("a header with no version is refused as well", async () => {
    const project = cli.create();
    const built = writeFrameworkRun(project.runs, { runId: "unversioned", scenarios: 1, repetitions: 1 });
    const header = JSON.parse(await Bun.file(join(built.location, "run.json")).text()) as Record<
      string,
      unknown
    >;
    delete header.formatVersion;
    writeFileSync(join(built.location, "run.json"), JSON.stringify(header));
    const result = await project.cli(["import", built.location]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("(none stated)");
  });

  test("a directory that is not a source is refused as unreadable", async () => {
    const project = cli.create();
    const result = await project.cli(["import", project.directory()]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("not a run directory");
  });

  test("an adapter written against an incompatible contract version is refused before anything is read", async () => {
    const project = cli.create({ adapter: { module: FUTURE_CONTRACT_MODULE } });
    const built = multiArmLiveRun(project.runs);
    const result = await project.cli(["import", built.location]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("declares contract version 99");
    expect(result.stderr).toContain("this build supports 1");
    expect(await Bun.file(project.storePath).exists()).toBe(false);
  });

  test("an adapter module that cannot be found, or has no such export, says so", async () => {
    const missing = cli.create({ adapter: { module: "./no-such-module.ts" } });
    const built = multiArmLiveRun(missing.runs);
    const notFound = await missing.cli(["import", built.location]);
    expect(notFound.code).toBe(4);
    expect(notFound.stderr).toContain("cannot find the adapter module");

    const wrongExport = cli.create({ adapter: { module: FACTORY_MODULE, export: "nope" } });
    const noExport = await wrongExport.cli(["import", multiArmLiveRun(wrongExport.runs).location]);
    expect(noExport.code).toBe(4);
    expect(noExport.stderr).toContain('has no export named "nope"');
  });

  test("errors are machine-readable under --json, on stderr", async () => {
    const project = cli.create();
    const result = await project.cli(["import", writeUnsupportedVersionRun(project.runs), "--json"]);
    expect(result.code).toBe(5);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 5 } });
  });
});
