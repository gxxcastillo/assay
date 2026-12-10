import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { EvidenceBundle } from "@assay/export";
import type { ProjectControls, RunReport } from "@assay/inspect";
import { openStore } from "@assay/store";
import type { CopyDeletion } from "@assay/store";
import {
  capturedTransform,
  importFromAdapter,
  multiArmLiveRun,
  placeCopies,
  referenceAdapter,
} from "@assay/testing";
import type { BuiltRun } from "@assay/testing";
import { downgradeStore, storeVersion, useCli } from "./support/harness";
import type { TestProject } from "./support/harness";

// The data controls through the CLI: deleting Assay's own copy of an artifact, the per-project
// opt-in for a hosted destination, how `show` and `list` state them, and a store from an older Assay.

const cli = useCli();

const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const readBundle = (path: string): EvidenceBundle => JSON.parse(readFileSync(path, "utf8")) as EvidenceBundle;

async function imported(project: TestProject, built: { location: string }): Promise<void> {
  const result = await project.cli(["import", built.location]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
}

/**
 * A project whose run was imported with every artifact captured and its bytes placed in Assay's copy
 * area, as a capture step would leave it. No command of this build captures; the library's fixtures do.
 */
async function withCapturedCopies(project: TestProject) {
  const built = multiArmLiveRun(project.runs);
  const store = openStore({ project: "demo", path: project.storePath });
  try {
    await importFromAdapter(store, referenceAdapter, {
      location: built.location,
      transform: capturedTransform,
    });
    placeCopies(store, built.location);
    return { built, copyArea: store.copyArea };
  } finally {
    store.close();
  }
}

const artifactsOf = async (project: TestProject, built: BuiltRun) =>
  (await project.cli(["show", built.runId, "--artifacts", "--json"])).json<RunReport>().artifacts;

describe("deleting Assay's own copy of an artifact", () => {
  test("shows the artifact as deleted in show and in a later export, and changes no other record", async () => {
    const project = cli.create();
    const { built, copyArea } = await withCapturedCopies(project);
    const before = await artifactsOf(project, built);
    expect(before.counts).toMatchObject({ captured: 30, deleted: 0 });
    const target = before.entries[0];
    if (target === undefined) throw new Error("no artifacts");
    const first = join(project.directory(), "before.json");
    expect((await project.cli(["export", "--run", built.runId, "--to", first])).code).toBe(0);
    const listingBefore = (await project.cli(["list", "--json"])).stdout;
    const copyPath = join(copyArea, target.locator);
    expect(existsSync(copyPath)).toBe(true);

    const result = await project.cli(["delete", target.id, "--reason", "owner asked", "--json"]);

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.json<{ result: string; deletion: CopyDeletion; name: string }>()).toMatchObject({
      result: "deleted",
      name: target.name,
      deletion: { artifact: target.id, reason: "owner asked", bytesRemoved: true },
    });
    expect(existsSync(copyPath)).toBe(false);
    // The other copies are untouched.
    for (const other of before.entries.filter((e) => e.id !== target.id)) {
      expect(existsSync(join(copyArea, other.locator)), other.locator).toBe(true);
    }

    // `show` says deleted, in the counts, the entry, and the trial that held it, in text and JSON.
    const after = await artifactsOf(project, built);
    expect(after.counts).toMatchObject({ captured: 29, deleted: 1 });
    const entry = after.entries.find((e) => e.id === target.id);
    expect(entry).toMatchObject({ availability: "deleted" });
    expect(entry?.reason).toContain("owner asked");
    const text = await project.cli(["show", built.runId, "--trials"]);
    expect(text.stdout).toContain("captured 29, deleted 1");
    expect(text.stdout).toMatch(/deleted\s+A0-base\/sc-01\.0\.txt/);
    expect(text.stdout).toContain("(1 deleted)");
    const trials = (await project.cli(["show", built.runId, "--trials", "--json"])).json<RunReport>().trials;
    expect(trials.reduce((n, t) => n + t.deletedOutputs, 0)).toBe(1);

    // No record moved: the listing is the same, and a later export differs only in what it says about artifacts.
    expect((await project.cli(["list", "--json"])).stdout).toBe(listingBefore);
    const second = join(project.directory(), "after.json");
    const exported = await project.cli(["export", "--run", built.runId, "--to", second, "--json"]);
    expect(exported.code).toBe(0);
    const a = readBundle(first);
    const b = readBundle(second);
    expect(b.records).toEqual(a.records);
    expect(b.relations).toEqual(a.relations);
    expect(b.identities).toEqual(a.identities);
    expect(b.artifacts.find((x) => x.id === target.id)?.availability).toBe("deleted");
    expect(b.artifacts.filter((x) => x.availability === "deleted")).toHaveLength(1);
    expect(b.deletions).toMatchObject([{ artifact: target.id, reason: "owner asked", bytesRemoved: true }]);
    expect(b.completeness.artifacts.byAvailability).toMatchObject({ captured: 29, deleted: 1 });
    expect(exported.stdout).toContain('"deleted": 1');
    const summary = await project.cli([
      "export",
      "--run",
      built.runId,
      "--to",
      join(project.directory(), "t.json"),
    ]);
    expect(summary.stdout).toContain("1 deleted copy among them");
    expect(summary.stdout).toMatch(/deleted\s+A0-base\/sc-01\.0\.txt/);
  });

  test("is worded the same by show and by a rescore's refusal, whether or not a file was found to remove", async () => {
    const project = cli.create();
    const { built, copyArea } = await withCapturedCopies(project);
    const [removed, absent] = (await artifactsOf(project, built)).entries;
    if (removed === undefined || absent === undefined) throw new Error("no artifacts");
    // The second copy was removed by hand first, so deleting it finds no file to remove.
    rmSync(join(copyArea, absent.locator));
    expect((await project.cli(["delete", removed.id, "--reason", "owner asked"])).code).toBe(0);
    expect((await project.cli(["delete", absent.id])).code).toBe(0);

    const shown = (await artifactsOf(project, built)).entries;
    const reasonOf = (id: string): string => {
      const reason = shown.find((e) => e.id === id)?.reason;
      if (reason === undefined || reason === null) throw new Error(`no reason for ${id}`);
      return reason;
    };
    expect(reasonOf(removed.id)).toContain("owner asked");
    expect(reasonOf(absent.id)).toContain("(no file was found to remove)");

    const listed = (await project.cli(["list", "--json"])).json<{ assessments: { id: string }[] }>();
    const assessment = listed.assessments[0];
    if (assessment === undefined) throw new Error("no assessment");
    const refusal = await project.cli([
      "rescore",
      assessment.id,
      "--label",
      "again",
      "--evaluator",
      "gates@4",
    ]);
    expect(refusal.code).toBe(10);
    expect(refusal.stderr).toContain(`is deleted: ${reasonOf(removed.id)}`);
    expect(refusal.stderr).toContain(`is deleted: ${reasonOf(absent.id)}`);
  });

  test("is idempotent: repeating it changes nothing and reports the first mark", async () => {
    const project = cli.create();
    const { built } = await withCapturedCopies(project);
    const target = (await artifactsOf(project, built)).entries[0];
    if (target === undefined) throw new Error("no artifacts");
    const first = (await project.cli(["delete", target.id, "--reason", "first", "--json"])).json<{
      deletion: CopyDeletion;
    }>();

    const again = await project.cli(["delete", target.id, "--reason", "second", "--json"]);

    expect(again.code).toBe(0);
    expect(again.json<{ result: string; deletion: CopyDeletion }>()).toMatchObject({
      result: "already_deleted",
      deletion: first.deletion,
    });
    const text = await project.cli(["delete", target.id]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("was already deleted at");
    expect(text.stdout).toContain("nothing changed");
    expect((await artifactsOf(project, built)).counts).toMatchObject({ deleted: 1 });
  });

  test("takes a unique prefix of the id, as show prints it, and says what it did", async () => {
    const project = cli.create();
    const { built, copyArea } = await withCapturedCopies(project);
    const target = (await artifactsOf(project, built)).entries[2];
    if (target === undefined) throw new Error("no artifacts");
    const shown = (await project.cli(["show", built.runId, "--artifacts"])).stdout;
    const short = new RegExp(
      `${target.name.replace(".", "\\.")} \\(.*\\) (artifact:sha256:[0-9a-f]{12})`,
    ).exec(shown)?.[1];
    expect(short).toBeDefined();

    const result = await project.cli(["delete", short as string, "--reason", "no longer needed"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`deleted Assay's copy of ${short} (${target.name}) in project demo`);
    expect(result.stdout).toContain(`the file was removed from ${copyArea}`);
    expect(result.stdout).toContain("reason: no longer needed");
    expect(result.stdout).toContain("no record was rewritten or removed");
    expect(existsSync(join(copyArea, target.locator))).toBe(false);

    const bad = await project.cli(["delete", "artifact:sha256:ffff"]);
    expect(bad.code).toBe(8);
    const notId = await project.cli(["delete", "outputs/x.txt"]);
    expect(notId.code).toBe(2);
    expect(notId.stderr).toContain("is not an artifact record id");
    const ambiguous = await project.cli(["delete", "artifact:sha256:"]);
    expect(ambiguous.code).toBe(2);
  });

  test("refuses an artifact the project keeps itself, and leaves the project's files as they were", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const entries = (await artifactsOf(project, built)).entries;
    const target = entries[0];
    if (target === undefined) throw new Error("no artifacts");
    const file = join(built.location, target.locator);
    const digest = sha(file);

    const result = await project.cli(["delete", target.id]);

    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Assay holds no copy of");
    expect(result.stderr).toContain("it is referenced");
    expect(result.stderr).toContain("stay where the project keeps them");
    expect(result.stderr).toContain("nothing was changed");
    expect(existsSync(file)).toBe(true);
    expect(sha(file)).toBe(digest);
    const json = await project.cli(["delete", target.id, "--json"]);
    expect((JSON.parse(json.stderr) as { error: { code: number; artifact: string } }).error).toMatchObject({
      code: 10,
      artifact: target.id,
    });
    expect((await artifactsOf(project, built)).counts).toMatchObject({ referenced: 30, deleted: 0 });
  });

  test("refuses an id that is not a stored artifact, and a project with no store", async () => {
    const project = cli.create();
    const none = await project.cli(["delete", `artifact:sha256:${"0".repeat(64)}`]);
    expect(none.code).toBe(8);
    expect(none.stderr).toContain("nothing to delete");
    expect(existsSync(project.storePath)).toBe(false);

    await imported(project, multiArmLiveRun(project.runs));
    const unknown = await project.cli(["delete", `artifact:sha256:${"0".repeat(64)}`]);
    expect(unknown.code).toBe(8);
    expect(unknown.stderr).toContain("is not an artifact record stored in this project");
    expect((await project.cli(["delete"])).code).toBe(2);
  });

  test("is allowed while the project is restricted, given the whole id; a prefix needs the evidence", async () => {
    const project = cli.create();
    const { built } = await withCapturedCopies(project);
    const [one, two] = (await artifactsOf(project, built)).entries;
    if (one === undefined || two === undefined) throw new Error("no artifacts");
    expect((await project.cli(["restrict", "--reason", "private"])).code).toBe(0);

    const byPrefix = await project.cli(["delete", two.id.slice(0, 30)]);
    expect(byPrefix.code).toBe(6);

    const whole = await project.cli(["delete", one.id, "--json"]);
    expect(whole.code).toBe(0);
    expect(whole.json<{ name: string | null; result: string }>()).toMatchObject({
      name: null,
      result: "deleted",
    });
    expect((await project.cli(["unrestrict"])).code).toBe(0);
    expect((await artifactsOf(project, built)).counts).toMatchObject({ deleted: 1 });
  });
});

describe("the hosted-destination opt-in", () => {
  test("is off by default and visible in show and list, per project", async () => {
    const project = cli.create();
    await imported(project, multiArmLiveRun(project.runs));

    const shown = await project.cli(["show"]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("HOSTED DESTINATIONS (opt-in, per project, off by default)");
    expect(shown.stdout).toContain("none enabled");
    expect(shown.stdout).toContain("unrestricted");
    const json = (await project.cli(["show", "--json"])).json<{
      controls: ProjectControls;
      store: { exists: boolean };
      deletedCopies: unknown[];
    }>();
    expect(json.controls).toMatchObject({
      project: "demo",
      restriction: null,
      hostedDestinations: [],
      copyArea: `${project.storePath}.captured`,
    });
    expect(json.deletedCopies).toEqual([]);
    expect((await project.cli(["list"])).stdout).toContain("hosted destinations: none enabled");

    // Another project's store has its own: enabling here does not enable there.
    const other = cli.create();
    await imported(other, multiArmLiveRun(other.runs));
    expect((await project.cli(["destination", "enable", "archive"])).code).toBe(0);
    expect(
      (await other.cli(["show", "--json"])).json<{ controls: ProjectControls }>().controls,
    ).toMatchObject({
      hostedDestinations: [],
    });
  });

  test("enable and disable are shown in show, with when and why, and are idempotent", async () => {
    const project = cli.create();
    await imported(project, multiArmLiveRun(project.runs));

    const enabled = await project.cli(["destination", "enable", "archive", "--reason", "owner agreed"]);
    expect(enabled.code).toBe(0);
    expect(enabled.stdout).toContain('hosted destination "archive" is now enabled for project demo');
    expect(enabled.stdout).toContain("Assay has no hosted transport of its own");
    const again = await project.cli(["destination", "enable", "archive", "--reason", "something else"]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("was already enabled");
    expect(
      (await project.cli(["destination", "enable", "archive", "--json"])).json<{ changed: boolean }>()
        .changed,
    ).toBe(false);

    const shown = await project.cli(["show"]);
    expect(shown.stdout).toMatch(/enabled: "archive" since \S+ \(owner agreed\)/);
    expect(shown.stdout).toContain("still sends nothing");
    expect((await project.cli(["list"])).stdout).toContain('hosted destinations: "archive" since');
    expect(
      (await project.cli(["list", "--json"])).json<{ controls: ProjectControls }>().controls
        .hostedDestinations,
    ).toEqual([{ destination: "archive", since: expect.any(String), reason: "owner agreed" }]);

    const disabled = await project.cli(["destination", "disable", "archive"]);
    expect(disabled.code).toBe(0);
    expect(disabled.stdout).toContain("is no longer enabled");
    expect((await project.cli(["show"])).stdout).toContain("none enabled");
    const never = await project.cli(["destination", "disable", "archive", "--json"]);
    expect(never.json<{ changed: boolean; enabled: boolean }>()).toMatchObject({
      changed: false,
      enabled: false,
    });
    expect((await project.cli(["destination", "disable", "never-enabled"])).stdout).toContain(
      "was not enabled",
    );
  });

  test("can be set before anything is imported, and disabling never creates a store", async () => {
    const project = cli.create();
    const gone = await project.cli(["destination", "disable", "archive"]);
    expect(gone.code).toBe(0);
    expect(gone.stdout).toContain("was not enabled");
    expect(existsSync(project.storePath)).toBe(false);

    expect((await project.cli(["destination", "enable", "archive"])).code).toBe(0);
    expect(existsSync(project.storePath)).toBe(true);
    expect(
      (await project.cli(["show", "--json"])).json<{ controls: ProjectControls }>().controls
        .hostedDestinations,
    ).toHaveLength(1);
  });

  test("is judged on the command line before anything is touched", async () => {
    const project = cli.create();
    for (const [args, message] of [
      [["destination"], "destination needs an argument"],
      [["destination", "enable"], "destination needs an argument"],
      [["destination", "frobnicate", "x"], "destination takes enable or disable"],
      [["destination", "enable", "   "], "name the destination"],
      [["destination", "disable", "x", "--reason", "why"], "does not take --reason"],
      [["destination", "enable", "x", "y"], "no more than 2"],
    ] as const) {
      const result = await project.cli([...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr, args.join(" ")).toContain(message);
    }
    expect(existsSync(project.storePath)).toBe(false);
  });
});

describe("show with no argument: the project's data controls", () => {
  test("states the restriction while the project is restricted, and withholds only the evidence", async () => {
    const project = cli.create();
    const { built } = await withCapturedCopies(project);
    const target = (await artifactsOf(project, built)).entries[0];
    if (target === undefined) throw new Error("no artifacts");
    expect((await project.cli(["delete", target.id, "--reason", "asked"])).code).toBe(0);
    expect((await project.cli(["destination", "enable", "archive"])).code).toBe(0);
    expect((await project.cli(["restrict", "--reason", "held-out set"])).code).toBe(0);

    const shown = await project.cli(["show"]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toMatch(/RESTRICTED since \S+: held-out set/);
    expect(shown.stdout).toContain('enabled: "archive"');
    expect(shown.stdout).toContain("deleted copies: not shown while the project is restricted");
    const json = (await project.cli(["show", "--json"])).json<{
      controls: ProjectControls;
      deletedCopies: unknown;
    }>();
    expect(json.controls.restriction).toMatchObject({ reason: "held-out set" });
    expect(json.deletedCopies).toBeNull();
    // The evidence itself stays refused.
    expect((await project.cli(["list"])).code).toBe(6);
    expect((await project.cli(["show", built.runId])).code).toBe(6);

    expect((await project.cli(["unrestrict"])).code).toBe(0);
    const open = await project.cli(["show"]);
    expect(open.stdout).toContain("deleted copies (1)");
    expect(open.stdout).toMatch(/deleted \S+: asked/);
    expect(open.stdout).toContain("`assay delete <artifact-id>`");
    expect(open.stdout).toContain(`kept in ${project.storePath}.captured`);
  });

  test("reports the defaults when there is no store, and creates none", async () => {
    const project = cli.create();
    const shown = await project.cli(["show"]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("not created yet");
    expect(shown.stdout).toContain("none enabled");
    expect(shown.stdout).toContain("no store yet, so Assay holds no copy");
    const json = (await project.cli(["show", "--json"])).json<{
      store: { exists: boolean };
      controls: ProjectControls;
    }>();
    expect(json.store.exists).toBe(false);
    expect(json.controls).toMatchObject({ restriction: null, hostedDestinations: [], copyArea: null });
    expect(existsSync(project.storePath)).toBe(false);

    const flagged = await project.cli(["show", "--members"]);
    expect(flagged.code).toBe(2);
    expect(flagged.stderr).toContain("apply to a run, assessment or observation");
  });
});

describe("a store from an older Assay", () => {
  test("is refused by every command that only reads, with exit 7 and what to do, and is left as it was", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    downgradeStore(project.storePath);
    const before = sha(project.storePath);

    for (const args of [
      ["list"],
      ["show", built.runId],
      ["export", "--all", "--to", join(project.directory(), "e.json")],
      ["compare", "--baseline", "assessment:sha256:aaaa", "--candidate", "assessment:sha256:bbbb"],
    ]) {
      const result = await project.cli(args);
      expect(result.code, args.join(" ")).toBe(7);
      expect(result.stderr, args.join(" ")).toContain("has schema version 1 and must be upgraded");
      expect(result.stderr, args.join(" ")).toContain("run `assay import <source>` again");
      expect(result.stderr, args.join(" ")).toContain("An older Assay cannot read the store afterwards");
    }
    const json = await project.cli(["list", "--json"]);
    expect(json.code).toBe(7);
    expect(JSON.parse(json.stderr)).toMatchObject({ error: { code: 7, storeVersion: 1 } });
    expect(storeVersion(project.storePath)).toBe(1);
    expect(sha(project.storePath)).toBe(before);
  });

  test("`show` with no argument reports its controls as they are, restricted or not, and does not upgrade it", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    downgradeStore(project.storePath);
    const before = sha(project.storePath);

    const open = await project.cli(["show", "--json"]);
    expect(open.code).toBe(0);
    expect(open.stderr).toBe("");
    const plain = open.json<{
      store: { exists: boolean; olderVersion: number };
      controls: ProjectControls;
      deletedCopies: unknown;
    }>();
    expect(plain.store).toMatchObject({ exists: true, olderVersion: 1 });
    expect(plain.controls).toMatchObject({ restriction: null, hostedDestinations: [] });
    expect(plain.controls.copyArea).toBe(`${project.storePath}.captured`);
    expect(plain.deletedCopies).toEqual([]);
    expect(sha(project.storePath)).toBe(before);

    // Restricted: the restriction and its reason are reported, not refused; the file still is not touched.
    const raw = new Database(project.storePath);
    raw.run(
      "INSERT INTO restriction (project, reason, since) VALUES ('demo', 'held-out set', '2030-01-01T00:00:00.000Z')",
    );
    raw.close();
    const restrictedBefore = sha(project.storePath);
    const restricted = await project.cli(["show", "--json"]);
    expect(restricted.code).toBe(0);
    const json = restricted.json<{ controls: ProjectControls; deletedCopies: unknown }>();
    expect(json.controls.restriction).toMatchObject({
      reason: "held-out set",
      since: "2030-01-01T00:00:00.000Z",
    });
    expect(json.controls.hostedDestinations).toEqual([]);
    expect(json.deletedCopies).toBeNull();
    const text = await project.cli(["show"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("RESTRICTED since 2030-01-01T00:00:00.000Z: held-out set");
    expect(text.stdout).toContain("none enabled");
    expect(text.stdout).toContain("schema version 1");
    expect(storeVersion(project.storePath)).toBe(1);
    expect(sha(project.storePath)).toBe(restrictedBefore);
  });

  test("is upgraded in place by a command that writes, with no record changed", async () => {
    const project = cli.create();
    const built = multiArmLiveRun(project.runs);
    await imported(project, built);
    const listing = (await project.cli(["list", "--json"])).json<{ counts: unknown; runs: unknown }>();
    downgradeStore(project.storePath);

    // The repeat import the message suggests stores nothing new and brings the store up to date.
    const repeat = await project.cli(["import", built.location, "--json"]);
    expect(repeat.code).toBe(0);
    expect(repeat.json<{ stored: number }>().stored).toBe(0);
    expect(storeVersion(project.storePath)).toBe(2);
    const after = (await project.cli(["list", "--json"])).json<{ counts: unknown; runs: unknown }>();
    expect(after.counts).toEqual(listing.counts);
    expect(after.runs).toEqual(listing.runs);

    // The other commands that write open it the same way, never creating one.
    downgradeStore(project.storePath);
    expect((await project.cli(["destination", "enable", "archive"])).code).toBe(0);
    expect(storeVersion(project.storePath)).toBe(2);
    downgradeStore(project.storePath);
    expect((await project.cli(["unrestrict"])).code).toBe(0);
    expect(storeVersion(project.storePath)).toBe(2);
    downgradeStore(project.storePath);
    expect((await project.cli(["destination", "disable", "archive"])).code).toBe(0);
    expect(storeVersion(project.storePath)).toBe(2);
    downgradeStore(project.storePath);
    const gone = await project.cli(["delete", `artifact:sha256:${"0".repeat(64)}`]);
    expect(gone.code).toBe(8);
    expect(storeVersion(project.storePath)).toBe(2);
  });
});
