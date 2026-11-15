import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { canonicalJson } from "@assay/records";
import type { ArtifactRecord } from "@assay/records";
import { ProjectRestrictedError } from "@assay/store";
import type { Store } from "@assay/store";
import {
  capturedTransform,
  importFromAdapter,
  multiArmLiveRun,
  placeCopies,
  referenceAdapter,
} from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { inspectRun, listProject, projectControls } from "../src/index";

const workspace = useWorkspace("demo");

/** A run whose artifacts Assay holds, with the bytes in the copy area. */
async function capturedRun(store: Store) {
  const built = multiArmLiveRun(workspace.directory());
  await importFromAdapter(store, referenceAdapter, {
    location: built.location,
    transform: (records) => capturedTransform(records),
  });
  placeCopies(store, built.location);
  const ref = { suite: "answers", key: { scheme: "native", runId: built.runId } } as const;
  return { built, ref };
}

const artifactsOf = (store: Store, ref: Parameters<Store["listObservations"]>[0]["run"]) =>
  store
    .listObservations({ run: ref })
    .flatMap((o) => o.record.outputs.map((out) => ({ trial: o.identity, id: out.artifact })));

/** Every stored version of every record of the run, as the exact text stored. */
function recordsOf(store: Store, ref: Parameters<Store["listObservations"]>[0]["run"]): string[] {
  const entries = [
    ...store.listObservations({ run: ref }),
    ...store.listEvaluations({ run: ref }),
    ...store.listAssessments({ run: ref }),
  ];
  return entries
    .flatMap((e) => e.versions.map((v) => `${v.id} ${canonicalJson(store.getVersion(v.id)?.record)}`))
    .sort();
}

describe("a deleted copy", () => {
  test("shows as deleted in the run report, distinct from missing, and the trial says so", async () => {
    const store = workspace.open();
    const { ref } = await capturedRun(store);
    const before = await inspectRun(store, ref);
    expect(before.artifacts.counts).toMatchObject({ captured: 30, deleted: 0, missing: 0 });

    const [target] = artifactsOf(store, ref);
    if (target === undefined) throw new Error("no artifacts");
    store.deleteCopy(target.id, { reason: "user asked" });

    const after = await inspectRun(store, ref);
    expect(after.artifacts.counts).toMatchObject({ captured: 29, deleted: 1, missing: 0 });
    const entry = after.artifacts.entries.find((e) => e.id === target.id);
    expect(entry?.availability).toBe("deleted");
    expect(entry?.reason).toContain("user asked");
    expect(after.trials.find((t) => t.identity === target.trial)?.deletedOutputs).toBe(1);
    expect(after.trials.filter((t) => t.deletedOutputs > 0)).toHaveLength(1);
  });

  test("is deleted even when verification is off, and a file removed by hand is missing, not deleted", async () => {
    const store = workspace.open();
    const { ref } = await capturedRun(store);
    const [deleted, lost] = artifactsOf(store, ref);
    if (deleted === undefined || lost === undefined) throw new Error("no artifacts");
    store.deleteCopy(deleted.id);
    const record = store.getVersion(lost.id)?.record as ArtifactRecord;
    rmSync(join(store.copyArea, record.locator));

    const unverified = await inspectRun(store, ref, { verify: false });
    expect(unverified.artifacts.counts).toMatchObject({ deleted: 1, not_checked: 29 });

    const verified = await inspectRun(store, ref);
    expect(verified.artifacts.counts).toMatchObject({ deleted: 1, missing: 1, captured: 28 });
    expect(verified.artifacts.entries.find((e) => e.id === lost.id)?.availability).toBe("missing");
  });

  test("a captured artifact whose bytes Assay never placed in its copy area reads missing, though the project's own file is there, and deleting it removes nothing of the project's", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, {
      location: built.location,
      transform: (records) => capturedTransform(records),
    });
    // No placeCopies: the adapter declared custody `captured`, but Assay holds no bytes.
    const ref = { suite: "answers", key: { scheme: "native", runId: built.runId } } as const;
    const [artifact] = artifactsOf(store, ref);
    if (artifact === undefined) throw new Error("no artifacts");
    const record = store.getVersion(artifact.id)?.record as ArtifactRecord;
    expect(existsSync(join(built.location, record.locator))).toBe(true);

    const report = await inspectRun(store, ref);
    expect(report.artifacts.counts).toMatchObject({ missing: 30, captured: 0 });
    expect(report.artifacts.entries.find((e) => e.id === artifact.id)?.availability).toBe("missing");
    expect(store.deleteCopy(artifact.id)).toMatchObject({
      result: "deleted",
      deletion: { bytesRemoved: false },
    });
    expect(existsSync(join(built.location, record.locator))).toBe(true);
  });

  test("changes no other record, and listing the project still counts the same", async () => {
    const store = workspace.open();
    const { ref } = await capturedRun(store);
    const before = recordsOf(store, ref);
    const listed = JSON.stringify(listProject(store));
    for (const artifact of artifactsOf(store, ref).slice(0, 5)) store.deleteCopy(artifact.id);
    expect(recordsOf(store, ref)).toEqual(before);
    expect(JSON.stringify(listProject(store))).toBe(listed);
  });
});

describe("the project's data controls", () => {
  test("state the restriction and the enabled hosted destinations, and are readable while restricted", () => {
    const store = workspace.open();
    expect(projectControls(store)).toEqual({
      project: "demo",
      restriction: null,
      hostedDestinations: [],
      copyArea: store.copyArea,
    });

    store.enableDestination("judge-cloud", "owner agreed");
    store.restrict("held-out material");
    const controls = projectControls(store);
    expect(controls.restriction?.reason).toBe("held-out material");
    expect(controls.hostedDestinations.map((d) => [d.destination, d.reason])).toEqual([
      ["judge-cloud", "owner agreed"],
    ]);
    // The evidence itself is still refused.
    expect(() => listProject(store)).toThrow(ProjectRestrictedError);
  });
});
