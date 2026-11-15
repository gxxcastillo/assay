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
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { recordId, validateRecord } from "@assay/records";
import type { AnyRecord, RecordId } from "@assay/records";
import { ProjectRestrictedError } from "@assay/store";
import type { RunRef, Store } from "@assay/store";
import {
  alterSource,
  capturedTransform,
  copySource,
  directPopulation,
  importFromAdapter,
  legacyRun,
  multiArmLiveRun,
  placeCopies,
  referenceAdapter,
  reviewedRun,
  scorerCorrectionRuns,
} from "@assay/testing";
import type { BuiltRun } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import {
  ExportDestinationError,
  ExportRefusedError,
  ExportSelectionError,
  HostedTransportNotImplementedError,
  buildBundle,
  exportEvidence,
  serializeBundle,
} from "../src/index";
import { writeLocal } from "../src/deliver";
import type { WriteBytes } from "../src/deliver";

const workspace = useWorkspace("demo");
const REPOSITORY = resolve(import.meta.dir, "../../..");

const refOf = (built: BuiltRun): RunRef => ({
  suite: "answers",
  key: { scheme: "native", runId: built.runId },
});

async function imported(store: Store, built: BuiltRun, captured = false) {
  await importFromAdapter(store, referenceAdapter, {
    location: built.location,
    ...(captured ? { transform: capturedTransform } : {}),
  });
  if (captured) placeCopies(store, built.location);
}

const outputPath = (name = "evidence.json") => join(workspace.directory(), "out", name);

const run = (built: BuiltRun) => ({ runs: [refOf(built)] });

describe("a restricted project", () => {
  test("is refused with the stored reason, to a file or to a hosted destination, and nothing is written", async () => {
    const store = workspace.open();
    await imported(store, multiArmLiveRun(workspace.directory()));
    store.restrict("held-out material belongs to its owner");
    const built = refOf({ runId: "alpha-2030-03-01" } as BuiltRun);
    const path = outputPath();

    const local = await exportEvidence(store, { runs: [built] }, { kind: "local", path }).catch(
      (e: unknown) => e,
    );
    expect(local).toBeInstanceOf(ProjectRestrictedError);
    expect((local as Error).message).toContain("held-out material belongs to its owner");
    expect(existsSync(join(path, ".."))).toBe(false);
    expect(await buildBundle(store, { all: true }).catch((e: unknown) => e)).toBeInstanceOf(
      ProjectRestrictedError,
    );

    store.enableDestination("archive");
    const hosted = await exportEvidence(store, { all: true }, { kind: "hosted", name: "archive" }).catch(
      (e: unknown) => e,
    );
    expect(hosted).toBeInstanceOf(ExportRefusedError);
    expect((hosted as ExportRefusedError).restricted).toBe(true);
    expect((hosted as Error).message).toContain("held-out material belongs to its owner");
    expect((hosted as ExportRefusedError).refusals.map((r) => r.check)).toEqual(["permission"]);

    store.lift();
    const ok = await exportEvidence(store, { all: true }, { kind: "local", path });
    expect(ok.delivery.bytes).toBeGreaterThan(0);
  });

  test("is refused before the selection is looked at, so an empty selection gets the restriction, not a selection error", async () => {
    const store = workspace.open();
    await imported(store, multiArmLiveRun(workspace.directory()));
    store.restrict("held-out material belongs to its owner");
    const path = outputPath();

    const local = await exportEvidence(store, {}, { kind: "local", path }).catch((e: unknown) => e);
    expect(local).toBeInstanceOf(ProjectRestrictedError);
    expect((local as Error).message).toContain("held-out material belongs to its owner");
    expect(existsSync(path)).toBe(false);

    // A hosted destination still gets the gate's reasons, with an empty selection too.
    store.enableDestination("archive");
    const hosted = await exportEvidence(store, {}, { kind: "hosted", name: "archive" }).catch(
      (e: unknown) => e,
    );
    expect(hosted).toBeInstanceOf(ExportRefusedError);
    expect((hosted as ExportRefusedError).refusals.map((r) => r.check)).toEqual(["permission"]);

    // Not restricted: the empty selection is the problem again.
    store.lift();
    expect(await exportEvidence(store, {}, { kind: "local", path }).catch((e: unknown) => e)).toBeInstanceOf(
      ExportSelectionError,
    );
  });
});

describe("what a bundle holds", () => {
  test("keeps relationships and every version, so it can be read, verified, and imported elsewhere", async () => {
    const store = workspace.open();
    const built = reviewedRun(workspace.directory());
    await imported(store, built);

    const bundle = await buildBundle(store, run(built));

    const kinds = new Set(bundle.records.map((r) => r.kind));
    expect([...kinds].sort()).toEqual([
      "artifact",
      "assessment",
      "evaluation",
      "observation",
      "run",
      "source",
    ]);
    // Every record is named by the digest of its own content, exactly as stored.
    for (const entry of bundle.records) {
      expect(recordId(entry.record)).toBe(entry.id);
      expect(validateRecord(entry.record).ok).toBe(true);
      expect(store.getVersion(entry.id)?.record).toEqual(entry.record);
    }
    // Every reference the store holds for a record is in the bundle, and points at a record in it.
    const ids = new Set(bundle.records.map((r) => r.id));
    let references = 0;
    for (const entry of bundle.records) {
      for (const related of store.relations(entry.id).references) {
        references += 1;
        expect(bundle.relations).toContainEqual({
          from: entry.id,
          relation: related.relation,
          to: related.id,
        });
        expect(ids.has(related.id)).toBe(true);
      }
    }
    expect(bundle.relations).toHaveLength(references);
    // Amendments supersede their originals and populations list their members: the relations say so.
    const relations = new Set(bundle.relations.map((r) => r.relation));
    expect(relations.has("supersedes")).toBe(true);
    expect(relations.has("member")).toBe(true);
    expect(relations.has("output")).toBe(true);
    // The run's reviewed and original assessments both travel.
    const labels = bundle.records.flatMap((r) => (r.record.kind === "assessment" ? [r.record.label] : []));
    expect(labels).toContain("original");
    expect(labels).toContain("reviewed-1");

    // Imported into an empty project, the bundle's records give the same history.
    const elsewhere = workspace.open();
    const report = elsewhere.importRecords(bundle.records.map((r) => r.record));
    expect(report.conflicts).toBe(0);
    expect(report.stored).toBe(bundle.records.length);
    expect(elsewhere.counts()).toEqual(store.counts());
  });

  test("an assessment selected alone brings the evidence it stands on and nothing from other arms", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await imported(store, built);
    const [first] = store.listAssessments({ run: refOf(built), armId: "A1-terse" });
    if (first === undefined) throw new Error("no assessment");

    const bundle = await buildBundle(store, { assessments: [first.id] });
    const arms = new Set(
      bundle.records.flatMap((r) =>
        r.record.kind === "observation" && r.record.key.scheme === "native" ? [r.record.key.armId] : [],
      ),
    );
    expect([...arms]).toEqual(["A1-terse"]);
    expect(bundle.records.filter((r) => r.kind === "run")).toHaveLength(1);
    expect(bundle.records.filter((r) => r.kind === "assessment")).toHaveLength(1);
    expect(bundle.records.filter((r) => r.kind === "evaluation")).toHaveLength(10);
    expect(bundle.artifacts).toHaveLength(10);
  });

  test("an observation selected alone brings its run and its output", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await imported(store, built);
    const observation = store.listObservations({ run: refOf(built) })[0];
    if (observation === undefined) throw new Error("no observation");

    const bundle = await buildBundle(store, { observations: [observation.id] });
    expect(bundle.records.map((r) => r.kind).sort()).toEqual(["artifact", "observation", "run", "source"]);
    expect(bundle.artifacts[0]?.usedBy).toEqual([{ observation: observation.id, role: "response" }]);
  });

  test("both versions of a conflicted import travel together, and the conflict is stated", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await imported(store, built);
    const altered = copySource(built.location, workspace.directory());
    alterSource(altered);
    await importFromAdapter(store, referenceAdapter, { location: altered });
    expect(store.counts().observation.conflicts).toBeGreaterThan(0);

    const bundle = await buildBundle(store, run(built));

    const conflicted = bundle.identities.filter((i) => i.conflict);
    expect(conflicted.length).toBeGreaterThan(0);
    for (const identity of conflicted) {
      expect(identity.versions.length).toBeGreaterThan(1);
      for (const version of identity.versions) {
        expect(bundle.records.find((r) => r.id === version.id)).toBeDefined();
      }
      // The first stored version stays first: that is the one reads use.
      expect(store.get(identity.identity)?.id).toBe(identity.versions[0]?.id);
    }
    const versions = bundle.records.filter((r) => r.kind === "observation").length;
    expect(versions).toBe(store.counts().observation.versions);
  });

  test("names no artifact for a source that saved none, and then says it is self-contained", async () => {
    const store = workspace.open();
    const legacy = legacyRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: legacy.location });
    const bundle = await buildBundle(store, { all: true });
    expect(bundle.artifacts).toEqual([]);
    expect(bundle.completeness).toMatchObject({
      selfContained: true,
      artifacts: { total: 0, unavailable: 0 },
    });
    expect(bundle.completeness.notes).toEqual([]);
  });

  test("states a run that an assessment names and the store does not hold", async () => {
    const store = workspace.open();
    const population = directPopulation({
      runId: "orphan",
      cases: [{ id: "c", trials: [{ results: { g: "passed" } }] }],
    });
    store.importRecords(population.records.filter((r) => r.kind !== "run"));

    const bundle = await buildBundle(store, { assessments: [population.assessment] });

    expect(bundle.records.some((r) => r.kind === "run")).toBe(false);
    expect(bundle.completeness.runsNotStored).toHaveLength(1);
    expect(bundle.completeness.notes.join(" ")).toContain("not stored here");
  });
});

describe("what a bundle says about artifacts", () => {
  test("states each artifact's state and never claims to be self-contained", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await imported(store, built);
    const artifacts = (await buildBundle(store, run(built))).artifacts;
    expect(artifacts).toHaveLength(30);
    expect(artifacts.every((a) => a.availability === "referenced" && a.bytes === "not_included")).toBe(true);

    // One output goes missing, one changes, one cannot be read.
    const [gone, changed, locked] = artifacts;
    if (gone === undefined || changed === undefined || locked === undefined) throw new Error("no artifacts");
    rmSync(join(built.location, gone.locator));
    appendFileSync(join(built.location, changed.locator), " edited later");
    chmodSync(join(built.location, locked.locator), 0o000);
    try {
      const bundle = await buildBundle(store, run(built));
      const stateOf = (id: RecordId<"artifact">) => bundle.artifacts.find((a) => a.id === id)?.availability;
      expect(stateOf(gone.id)).toBe("missing");
      expect(stateOf(changed.id)).toBe("changed");
      expect(stateOf(locked.id)).toBe("unverifiable");
      expect(bundle.completeness).toMatchObject({
        selfContained: false,
        artifactBytes: "not_included",
        artifacts: {
          total: 30,
          unavailable: 3,
          byAvailability: {
            referenced: 27,
            missing: 1,
            changed: 1,
            unverifiable: 1,
            captured: 0,
            deleted: 0,
          },
        },
      });
      expect(bundle.completeness.notes.join(" ")).toContain("not self-contained");
      expect(bundle.completeness.notes.join(" ")).toContain("3 artifact(s) cannot be had as recorded");
      expect(bundle.artifacts.find((a) => a.id === changed.id)?.reason).toContain("bytes");
      // The records themselves say nothing different: the artifact record is the evidence it was.
      expect(bundle.records.find((r) => r.id === changed.id)?.record).toEqual(
        store.getVersion(changed.id)?.record as AnyRecord,
      );
    } finally {
      chmodSync(join(built.location, locked.locator), 0o644);
    }
  });

  test("shows a deleted copy as deleted, distinct from missing, and changes no record", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await imported(store, built, true);
    const before = await buildBundle(store, run(built));
    expect(before.artifacts.every((a) => a.availability === "captured" && a.custody === "captured")).toBe(
      true,
    );
    expect(before.deletions).toEqual([]);

    const [target, lost] = before.artifacts;
    if (target === undefined || lost === undefined) throw new Error("no artifacts");
    store.deleteCopy(target.id, { reason: "user asked" });
    rmSync(join(store.copyArea, lost.locator));
    const after = await buildBundle(store, run(built));

    expect(after.records).toEqual(before.records);
    expect(after.relations).toEqual(before.relations);
    expect(after.identities).toEqual(before.identities);
    expect(after.artifacts.find((a) => a.id === target.id)?.availability).toBe("deleted");
    expect(after.artifacts.find((a) => a.id === target.id)?.reason).toContain("user asked");
    expect(after.artifacts.find((a) => a.id === lost.id)?.availability).toBe("missing");
    expect(after.deletions).toMatchObject([
      { artifact: target.id, reason: "user asked", bytesRemoved: true },
    ]);
    expect(after.completeness.artifacts.byAvailability).toMatchObject({
      captured: 28,
      deleted: 1,
      missing: 1,
    });
    expect(after.completeness.artifacts.unavailable).toBe(2);
    // The bundle is the same except for the artifact states it reports.
    const { artifacts: _a, deletions: _d, completeness: _c, ...rest } = after;
    const { artifacts: _a0, deletions: _d0, completeness: _c0, ...rest0 } = before;
    expect(rest).toEqual(rest0);
  });
});

describe("delivery", () => {
  test("is deterministic: the same selection of the same evidence is the same bytes", async () => {
    const store = workspace.open();
    const { before, after } = scorerCorrectionRuns(workspace.directory());
    await imported(store, before);
    await imported(store, after);
    const first = join(workspace.directory(), "first.json");
    const second = join(workspace.directory(), "second.json");

    const one = await exportEvidence(store, { all: true }, { kind: "local", path: first });
    const two = await exportEvidence(store, { all: true }, { kind: "local", path: second });
    const reopened = await exportEvidence(
      workspace.open(store.path),
      { all: true },
      { kind: "local", path: join(workspace.directory(), "third.json") },
    );

    expect(readFileSync(first)).toEqual(readFileSync(second));
    expect(one.digest).toBe(two.digest);
    expect(reopened.digest).toBe(one.digest);
    expect(readFileSync(first, "utf8")).toBe(serializeBundle(one.bundle));
    // A selection made another way (every run named, then all) holds the same evidence.
    const named = await buildBundle(store, { runs: [refOf(before), refOf(after)], assessments: [] });
    expect(named.records).toEqual(one.bundle.records);
    // The file parses back to the bundle.
    expect(JSON.parse(readFileSync(first, "utf8"))).toEqual(JSON.parse(JSON.stringify(one.bundle)));
  });

  test("writes owner-only through a temporary file that does not stay", async () => {
    const store = workspace.open();
    await imported(store, multiArmLiveRun(workspace.directory()));
    const path = outputPath();
    const result = await exportEvidence(store, { all: true }, { kind: "local", path });
    expect(result.delivery).toEqual({ kind: "local", path, bytes: statSync(path).size });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(path, ".."))).toEqual(["evidence.json"]);
  });

  test("writes every byte when the device takes the bundle in pieces, and fails without a trace when it stops taking it", () => {
    const directory = join(workspace.directory(), "short");
    mkdirSync(directory, { recursive: true });
    const text = `${JSON.stringify({ filler: "x".repeat(5000) })}\n`;
    const path = join(directory, "evidence.json");

    // A write that accepts at most 7 bytes at a time: the whole text still arrives, in order.
    const calls: number[] = [];
    const slow: WriteBytes = (fd, bytes, offset, length) => {
      const take = Math.min(7, length);
      calls.push(take);
      return writeSync(fd, bytes, offset, take);
    };
    expect(writeLocal(path, text, false, slow)).toBe(new TextEncoder().encode(text).length);
    expect(calls.length).toBeGreaterThan(100);
    expect(readFileSync(path, "utf8")).toBe(text);

    // A write that takes some bytes and then none: nothing is left at the destination, no temp file stays.
    const second = join(directory, "second.json");
    let taken = 0;
    const stalls: WriteBytes = (fd, bytes, offset, length) => {
      if (taken >= 10) return 0;
      const take = Math.min(10 - taken, length);
      taken += take;
      return writeSync(fd, bytes, offset, take);
    };
    expect(() => writeLocal(second, text, true, stalls)).toThrow("could not be written completely");
    expect(existsSync(second)).toBe(false);
    expect(readdirSync(directory)).toEqual(["evidence.json"]);

    // A write that throws midway cleans up the same way.
    const failing: WriteBytes = () => {
      throw new Error("device error");
    };
    expect(() => writeLocal(second, text, false, failing)).toThrow("device error");
    expect(readdirSync(directory)).toEqual(["evidence.json"]);

    // An overwrite whose write cannot finish leaves the earlier file as it was.
    expect(() => writeLocal(path, "replacement", true, stalls)).toThrow("could not be written completely");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("refuses a path inside a repository unless the person chose that, an existing file unless overwriting, and a relative path", async () => {
    const store = workspace.open();
    await imported(store, multiArmLiveRun(workspace.directory()));
    const select = { all: true } as const;
    const inRepo = join(REPOSITORY, "evidence-export.json");
    await expect(exportEvidence(store, select, { kind: "local", path: inRepo })).rejects.toBeInstanceOf(
      ExportDestinationError,
    );
    expect(existsSync(inRepo)).toBe(false);

    const project = workspace.directory();
    mkdirSync(join(project, ".git"));
    const inside = join(project, "exports", "evidence.json");
    await expect(exportEvidence(store, select, { kind: "local", path: inside })).rejects.toThrow(
      /repository/,
    );
    expect(existsSync(join(project, "exports"))).toBe(false);
    await exportEvidence(store, select, { kind: "local", path: inside, allowInsideRepository: true });
    expect(existsSync(inside)).toBe(true);

    const taken = outputPath();
    await exportEvidence(store, select, { kind: "local", path: taken });
    const first = readFileSync(taken);
    await expect(exportEvidence(store, select, { kind: "local", path: taken })).rejects.toThrow(
      /already there/,
    );
    writeFileSync(taken, "something else");
    await exportEvidence(store, select, { kind: "local", path: taken, overwrite: true });
    expect(readFileSync(taken)).toEqual(first);

    await expect(exportEvidence(store, select, { kind: "local", path: "evidence.json" })).rejects.toThrow(
      /absolute/,
    );
  });

  test("refuses an empty selection and one that names what is not stored or is the wrong kind, before writing", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await imported(store, built);
    const path = outputPath();
    const dest = { kind: "local", path } as const;
    await expect(exportEvidence(store, {}, dest)).rejects.toBeInstanceOf(ExportSelectionError);
    const observation = store.listObservations({ run: refOf(built) })[0]?.id as RecordId<"observation">;
    const missing = (await exportEvidence(
      store,
      { runs: [{ suite: "answers", key: { scheme: "native", runId: "nope" } }] },
      dest,
    ).catch((e: unknown) => e)) as ExportSelectionError;
    expect(missing).toBeInstanceOf(ExportSelectionError);
    expect(missing.problems[0]).toContain("is not stored");
    const wrong = (await exportEvidence(store, { assessments: [observation as never] }, dest).catch(
      (e: unknown) => e,
    )) as ExportSelectionError;
    expect(wrong.problems[0]).toContain("not an assessment");
    expect(existsSync(path)).toBe(false);
  });
});

describe("a hosted destination", () => {
  const hosted = { kind: "hosted", name: "archive" } as const;

  test("is refused unless the project enabled that destination, which is off by default", async () => {
    const store = workspace.open();
    await imported(store, multiArmLiveRun(workspace.directory()));
    expect(store.destinations()).toEqual([]);
    const error = (await exportEvidence(store, { all: true }, hosted).catch(
      (e: unknown) => e,
    )) as ExportRefusedError;
    expect(error).toBeInstanceOf(ExportRefusedError);
    expect(error.refusals.map((r) => r.check)).toEqual(["destination_opt_in"]);
    expect(error.message).toContain('hosted destination "archive", which this project has not enabled');

    // Another destination's opt-in is not this one's.
    store.enableDestination("other");
    expect(await exportEvidence(store, { all: true }, hosted).catch((e: unknown) => e)).toBeInstanceOf(
      ExportRefusedError,
    );
  });

  test("even when enabled, sends nothing: no hosted transport exists", async () => {
    const store = workspace.open();
    await imported(store, multiArmLiveRun(workspace.directory()));
    store.enableDestination("archive", "owner agreed");
    const error = (await exportEvidence(store, { all: true }, hosted).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(HostedTransportNotImplementedError);
    expect(error.message).toContain("no hosted transport exists");
    expect(error.message).toContain("nothing was sent");

    store.disableDestination("archive");
    expect(await exportEvidence(store, { all: true }, hosted).catch((e: unknown) => e)).toBeInstanceOf(
      ExportRefusedError,
    );
  });
});
