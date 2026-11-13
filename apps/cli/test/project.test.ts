import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ProjectListing, RunReport } from "@assay/inspect";
import { multiArmLiveRun } from "@assay/testing";
import { useCli } from "./support/harness";

// Finding the project and its store, refusing restricted and unsupported stores, and the command line
// itself: the parts of the CLI that are not about what evidence looks like.

const cli = useCli();

describe("finding the project configuration", () => {
  test("from the working directory, from a parent of it, by flag, and by environment variable", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await project.cli(["import", built.location]);

    expect((await project.cli(["list"])).code).toBe(0); // in the project directory
    expect((await project.cli(["list"], { cwd: project.runs })).code).toBe(0); // in a subdirectory

    const elsewhere = project.directory();
    const lost = await project.cli(["list"], { cwd: elsewhere });
    expect(lost.code).toBe(3);
    expect(lost.stderr).toContain("no project configuration found");
    expect(lost.stderr).toContain("assay.config.json");

    const byFlag = await project.cli(["list", "--config", project.configPath], { cwd: elsewhere });
    expect(byFlag.code).toBe(0);
    const byEnv = await project.cli(["list"], { cwd: elsewhere, env: { ASSAY_CONFIG: project.configPath } });
    expect(byEnv.code).toBe(0);
    expect(byEnv.stdout).toBe(byFlag.stdout);
    // The flag wins over the variable.
    const both = await project.cli(["list", "--config", join(elsewhere, "missing.json")], {
      cwd: elsewhere,
      env: { ASSAY_CONFIG: project.configPath },
    });
    expect(both.code).toBe(3);
    expect(both.stderr).toContain("named by --config");
  });

  test("a missing, unreadable, or invalid configuration is refused with every problem named", async () => {
    const project = cli.create();
    writeFileSync(project.configPath, "{ not json");
    const broken = await project.cli(["list"]);
    expect(broken.code).toBe(3);
    expect(broken.stderr).toContain("is not valid JSON");

    writeFileSync(
      project.configPath,
      JSON.stringify({ version: 2, project: "../escape", adapter: {}, sources: "x" }),
    );
    const invalid = await project.cli(["import", "anything"]);
    expect(invalid.code).toBe(3);
    expect(invalid.stderr).toContain("invalid project configuration");
    expect(invalid.stderr).toContain("version");
    expect(invalid.stderr).toContain("project");
  });
});

describe("where the store lives", () => {
  test("by default in a private per-user data directory, owner-only, outside every repository", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    const result = await project.cli(["import", built.location, "--json"]);
    expect(result.code).toBe(0);
    expect(result.json<{ store: string }>().store).toBe(project.storePath);
    expect(existsSync(project.storePath)).toBe(true);

    if (process.platform !== "win32") {
      expect(statSync(project.storePath).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(project.storePath)).mode & 0o777).toBe(0o700);
    }
    for (
      let directory = dirname(project.storePath);
      dirname(directory) !== directory;
      directory = dirname(directory)
    ) {
      expect(existsSync(join(directory, ".git")), directory).toBe(false);
    }
  });

  test("falls back to ~/.local/share when XDG_DATA_HOME is not set", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    const result = await project.cli(["import", built.location], { env: { XDG_DATA_HOME: undefined } });
    expect(result.code).toBe(0);
    expect(
      existsSync(join(project.home, ".local", "share", "assay", "projects", "demo", "store.sqlite")),
    ).toBe(true);
    expect(existsSync(project.storePath)).toBe(false);
  });

  test("a default location inside a git repository is refused, and nothing is created", async () => {
    const project = cli.create();
    const repository = join(project.dir, "some-repository");
    mkdirSync(join(repository, ".git"), { recursive: true });
    const built = multiArmLiveRun(project.runs);
    const data = join(repository, "data");
    const result = await project.cli(["import", built.location], { env: { XDG_DATA_HOME: data } });
    expect(result.code).toBe(7);
    expect(result.stderr).toContain("evidence must stay outside every repository");
    expect(existsSync(data)).toBe(false);
  });

  test("the --store flag and ASSAY_STORE override the default, and the flag wins", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    const byFlag = join(project.dir, "by-flag.sqlite");
    const byEnv = join(project.dir, "by-env.sqlite");

    expect((await project.cli(["import", built.location, "--store", byFlag])).code).toBe(0);
    expect(existsSync(byFlag)).toBe(true);
    expect(existsSync(project.storePath)).toBe(false);

    const empty = await project.cli(["list", "--json"], { env: { ASSAY_STORE: byEnv } });
    expect(empty.json<{ store: { exists: boolean } }>().store.exists).toBe(false);
    const both = await project.cli(["list", "--json", "--store", byFlag], { env: { ASSAY_STORE: byEnv } });
    expect(both.json<ProjectListing>().runs).toHaveLength(1);
  });

  test("a store belonging to another project is refused", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    const path = join(project.dir, "shared.sqlite");
    await project.cli(["import", built.location, "--store", path]);
    project.writeConfig({ project: "other" });
    const result = await project.cli(["list", "--store", path]);
    expect(result.code).toBe(7);
    expect(result.stderr).toContain('belongs to project "demo", not "other"');
  });
});

describe("a store this build cannot read", () => {
  test("is refused by every command that touches it, and left untouched", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await project.cli(["import", built.location]);
    const raw = new Database(project.storePath);
    raw.run("PRAGMA user_version = 99");
    raw.close();

    for (const args of [
      ["list"],
      ["show", built.runId],
      ["import", built.location],
      ["restrict", "--reason", "x"],
    ]) {
      const result = await project.cli(args);
      expect(result.code, args.join(" ")).toBe(7);
      expect(result.stderr, args.join(" ")).toContain("schema version 99");
      expect(result.stderr, args.join(" ")).toContain("written by a newer Assay");
      expect(result.stdout, args.join(" ")).toBe("");
    }
    const check = new Database(project.storePath, { readonly: true });
    expect((check.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(99);
    check.close();
  });

  test("a file that is not a store is refused, not overwritten", async () => {
    const project = cli.create();
    const path = join(project.dir, "notes.sqlite");
    writeFileSync(path, "this is a text file, not a database\n");
    const result = await project.cli(["list", "--store", path]);
    expect(result.code).toBe(7);
    expect(await Bun.file(path).text()).toBe("this is a text file, not a database\n");
  });
});

describe("a project access restriction", () => {
  const REASON = "held-out labels belong to the owning project";

  test("blocks list and show of restricted evidence, stating the reason, and can be lifted", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await project.cli(["import", built.location]);
    const reading = [["list"], ["show", built.runId], ["show", built.runId, "--arm", "A0-base"]];
    for (const args of reading) expect((await project.cli(args)).code).toBe(0);

    const restricted = await project.cli(["restrict", "--reason", REASON]);
    expect(restricted.code).toBe(0);
    expect(restricted.stdout).toContain(REASON);

    for (const args of [...reading, ["list", "--json"], ["show", built.runId, "--json", "--trials"]]) {
      const result = await project.cli(args);
      expect(result.code, args.join(" ")).toBe(6);
      expect(result.stdout, args.join(" ")).toBe("");
      expect(result.stderr, args.join(" ")).toContain("access-restricted");
      expect(result.stderr, args.join(" ")).toContain(REASON);
    }
    const asJson = await project.cli(["list", "--json"]);
    expect(JSON.parse(asJson.stderr)).toMatchObject({ error: { code: 6 } });

    const lifted = await project.cli(["unrestrict"]);
    expect(lifted.stdout).toContain("no longer access-restricted");
    for (const args of reading) expect((await project.cli(args)).code, args.join(" ")).toBe(0);
    expect((await project.cli(["unrestrict"])).stdout).toContain("was not restricted");
  });

  test("applies from a project's first use, and needs a stated reason", async () => {
    const project = cli.create();
    const noReason = await project.cli(["restrict"]);
    expect(noReason.code).toBe(2);
    expect(noReason.stderr).toContain("needs a reason");
    expect((await project.cli(["restrict", "--reason", "   "])).code).toBe(2);

    expect((await project.cli(["restrict", "--reason", REASON])).code).toBe(0);
    expect((await project.cli(["list"])).code).toBe(6);
    const json = await project.cli(["restrict", "--reason", REASON, "--json"]);
    expect(json.json<{ restricted: boolean; reason: string }>()).toMatchObject({
      restricted: true,
      reason: REASON,
    });
  });
});

describe("the command line", () => {
  test("help is available and a missing command is a usage error", async () => {
    const project = cli.create();
    const help = await project.cli(["--help"]);
    expect(help.code).toBe(0);
    for (const command of ["import", "list", "show", "restrict", "unrestrict"]) {
      expect(help.stdout).toContain(`assay ${command}`);
    }
    const none = await project.cli([]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("usage:");
    expect((await project.cli(["show", "--help"])).code).toBe(0);
  });

  test("unknown commands, unknown options, options meant for another command, and missing arguments are usage errors", async () => {
    const project = cli.create();
    const cases: [string[], RegExp][] = [
      [["frobnicate"], /unknown command "frobnicate"/],
      [["list", "--bogus"], /bogus/],
      [["list", "--arm", "A0"], /list does not take --arm/],
      [["import"], /import needs an argument/],
      [["show", "a", "b"], /no more than 1/],
      [["unrestrict", "--reason", "x"], /unrestrict does not take --reason/],
    ];
    for (const [args, message] of cases) {
      const result = await project.cli(args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr, args.join(" ")).toMatch(message);
      expect(result.stdout, args.join(" ")).toBe("");
    }
  });

  test("--json output is one JSON document for every command that prints evidence", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    for (const args of [["import", built.location], ["list"], ["show", built.runId]]) {
      const result = await project.cli([...args, "--json"]);
      expect(result.code).toBe(0);
      expect(() => JSON.parse(result.stdout), args.join(" ")).not.toThrow();
    }
    const report = (await project.cli(["show", built.runId, "--json"])).json<RunReport>();
    expect(report).toMatchObject({ kind: "run", project: "demo", key: { runId: built.runId } });
  });
});

describe("the real command", () => {
  const bin = join(import.meta.dir, "..", "src", "bin.ts");

  test("runs as its own process with its own exit codes", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    const env = { PATH: process.env.PATH ?? "", HOME: project.home, XDG_DATA_HOME: project.xdg };
    const run = (...args: string[]) =>
      Bun.spawnSync(["bun", bin, ...args], { cwd: project.dir, env, stdout: "pipe", stderr: "pipe" });

    const imported = run("import", built.location);
    expect(imported.exitCode).toBe(0);
    expect(imported.stdout.toString()).toContain("stored 95");

    const shown = run("show", built.runId, "--arm", "A2-verbose");
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout.toString()).toContain("-- arm A2-verbose only");

    const refused = run("show", "no-such-run");
    expect(refused.exitCode).toBe(8);
    expect(refused.stderr.toString()).toContain("assay: nothing matches");

    const lost = Bun.spawnSync(["bun", bin, "list"], {
      cwd: project.directory(),
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(lost.exitCode).toBe(3);
  });
});
