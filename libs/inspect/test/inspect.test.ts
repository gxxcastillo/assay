import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import type { Call } from "@assay/records";
import { ProjectRestrictedError } from "@assay/store";
import {
  alterSource,
  copySource,
  importFromAdapter,
  interruptedPaidCallRun,
  legacyRun,
  multiArmLiveRun,
  referenceAdapter,
  reviewedRun,
  unknownCostRun,
  writeFrameworkRun,
  writeLegacyRun,
} from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import {
  AmbiguousSubjectError,
  SubjectNotFoundError,
  UnknownArmError,
  inspectRun,
  listProject,
  resolveSubject,
  summarizeCalls,
} from "../src/index";

const workspace = useWorkspace("demo");

const call = (rest: Partial<Call>): Call => ({
  sequence: 0,
  origin: "live",
  status: "succeeded",
  cost: { basis: "billed", usd: 0.01 },
  ...rest,
});

describe("call totals", () => {
  test("a call with unknown cost is counted apart and never added as zero", () => {
    const totals = summarizeCalls([
      call({}),
      call({ sequence: 1, cost: { basis: "billed", usd: 0.0125 } }),
      call({ sequence: 2, status: "unknown", cost: { basis: "unknown", reason: "no outcome recorded" } }),
      call({ sequence: 3, origin: "mock", cost: { basis: "not_billed" } }),
    ]);
    expect(totals).toEqual({
      calls: 4,
      byOrigin: { live: 3, mock: 1, replay: 0 },
      byStatus: { succeeded: 3, failed: 0, unknown: 1 },
      billedUsd: 0.0225,
      billedCalls: 2,
      notBilledCalls: 1,
      unknownCostCalls: 1,
    });
  });

  test("no calls add up to nothing", () => {
    expect(summarizeCalls([])).toMatchObject({ calls: 0, billedUsd: 0, unknownCostCalls: 0 });
  });
});

describe("a run report", () => {
  test("selects one arm and keeps the others listed", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: built.location });
    const ref = { suite: "answers", key: { scheme: "native", runId: built.runId } } as const;

    const all = await inspectRun(store, ref);
    const one = await inspectRun(store, ref, { armId: "A1-terse" });
    expect(all.outcomes.trials).toBe(30);
    expect(one.outcomes.trials).toBe(10);
    expect(one.assessments.map((a) => a.armId)).toEqual(["A1-terse"]);
    expect(one.arms.map((a) => [a.armId, a.selected])).toEqual([
      ["A0-base", false],
      ["A1-terse", true],
      ["A2-verbose", false],
    ]);
    expect(one.artifacts.total).toBe(10);
    await expect(inspectRun(store, ref, { armId: "nope" })).rejects.toBeInstanceOf(UnknownArmError);
  });

  test("does not touch the files when verification is switched off", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: built.location });
    const report = await inspectRun(
      store,
      { suite: "answers", key: { scheme: "native", runId: built.runId } },
      { verify: false },
    );
    expect(report.artifacts).toMatchObject({ verified: false, total: 30, counts: { not_checked: 30 } });
  });

  test("reports an unknown-outcome paid call as unknown, with its trial as a non-completion", async () => {
    const store = workspace.open();
    const built = interruptedPaidCallRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: built.location });
    const report = await inspectRun(store, {
      suite: "answers",
      key: { scheme: "native", runId: built.runId },
    });
    expect(report.calls).toMatchObject({ byStatus: { unknown: 1 }, unknownCostCalls: 1, billedUsd: 0.025 });
    expect(report.failures.map((f) => [f.outcome, f.callsWithoutOutcome])).toEqual([
      ["interrupted", 1],
      ["interrupted", 0],
    ]);
  });

  test("names both versions of a conflicting trial and the fields in which they differ", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: built.location });
    const altered = copySource(built.location, workspace.directory());
    alterSource(altered);
    await importFromAdapter(store, referenceAdapter, { location: altered });

    const report = await inspectRun(store, {
      suite: "answers",
      key: { scheme: "native", runId: built.runId },
    });
    const trial = report.conflicts.find((c) => c.kind === "observation");
    expect(trial?.differs).toContain("outcome");
    expect(trial?.versions).toHaveLength(2);
    expect(trial?.versions.map((v) => v.fields.outcome)).toEqual(["completed", "failed"]);
    expect(trial?.versions.map((v) => v.selected)).toEqual([true, false]);
    // Only locations and import metadata differ between copies of the same source content, so the
    // source conflict is about its content digest alone.
    expect(report.conflicts.find((c) => c.kind === "source")?.differs).toEqual(["contentDigest"]);
    expect(report.outcomes.trials).toBe(30);
    expect(report.locations).toEqual([built.location, altered]);
  });
});

describe("a replayed run and a delegated one", () => {
  const ref = (runId: string) => ({ suite: "answers", key: { scheme: "native", runId } }) as const;

  test("counts trials that replay a saved result apart from independent ones, and names each original", async () => {
    const store = workspace.open();
    const root = workspace.directory();
    const original = writeFrameworkRun(root, {
      runId: "orig",
      arms: ["A0-base"],
      scenarios: 2,
      repetitions: 2,
    });
    await importFromAdapter(store, referenceAdapter, { location: original.location });
    const replay = writeFrameworkRun(root, {
      runId: "rep",
      arms: ["A0-base"],
      scenarios: 2,
      repetitions: 2,
      mode: "replay",
      replayFrom: [original.location],
    });
    await importFromAdapter(store, referenceAdapter, { location: replay.location });

    const first = await inspectRun(store, ref("orig"));
    const second = await inspectRun(store, ref("rep"), { verify: false });
    expect(first.lineage).toEqual({ derived: 0, independent: 4 });
    expect(first.trials.every((t) => t.derivedFrom === null)).toBe(true);
    expect(second.lineage).toEqual({ derived: 4, independent: 0 });
    expect(second.origin).toBe("replay");
    expect(second.trials.every((t) => t.derivedFrom !== null)).toBe(true);
    // Each replayed trial names its original, a stored trial of the first run.
    const originals = first.trials.map((t) => t.key);
    for (const trial of second.trials) {
      expect(originals).toContainEqual(trial.derivedFrom?.key as never);
    }
    expect(second.calls.billedUsd).toBe(0);
    expect(second.calls.byOrigin).toMatchObject({ live: 0, replay: 4 });
  });

  test("shows the delegated attempt carried by the source record, and none for a plain import", async () => {
    const store = workspace.open();
    const plain = writeFrameworkRun(workspace.directory(), { runId: "plain" });
    await importFromAdapter(store, referenceAdapter, { location: plain.location });
    const operation = {
      name: "run",
      mode: "mock",
      outcome: "completed",
      decision: "allowed",
      destination: { kind: "local" },
      spend: { state: "not_required" },
    } as const;
    const delegated = writeFrameworkRun(workspace.directory(), { runId: "delegated", mode: "mock" });
    await importFromAdapter(store, referenceAdapter, {
      location: delegated.location,
      transform: (records) =>
        records.map((r) => (r.kind === "source" ? { ...r, attempt: { ...r.attempt, operation } } : r)),
    });

    expect((await inspectRun(store, ref("plain"), { verify: false })).source?.operation).toBeNull();
    expect((await inspectRun(store, ref("delegated"), { verify: false })).source?.operation).toEqual(
      operation,
    );
  });
});

describe("listing a project", () => {
  test("carries each run's warnings onto its assessments", async () => {
    const store = workspace.open();
    const mock = writeFrameworkRun(workspace.directory(), {
      runId: "warned",
      mode: "mock",
      bank: "unsigned",
      arms: ["A0-base"],
      scenarios: 2,
      repetitions: 1,
      git: { dirty: true, changedPaths: ["x.ts"] },
    });
    const clean = multiArmLiveRun(workspace.directory());
    for (const built of [mock, clean]) {
      await importFromAdapter(store, referenceAdapter, { location: built.location });
    }
    const listing = listProject(store);
    expect(listing.runs.map((r) => [r.key.runId, r.warnings.map((w) => w.code)])).toEqual([
      ["warned", ["unsigned_bank", "dirty_tree"]],
      [clean.runId, []],
    ]);
    const forWarned = listing.assessments.filter((a) => a.run.runId === "warned");
    expect(forWarned).toHaveLength(1);
    expect(forWarned.every((a) => a.warnings.map((w) => w.code).join() === "unsigned_bank,dirty_tree")).toBe(
      true,
    );
    expect(
      listing.assessments.filter((a) => a.run.runId === clean.runId).every((a) => a.warnings.length === 0),
    ).toBe(true);
  });

  test("refuses while the project is restricted", async () => {
    const store = workspace.open();
    await importFromAdapter(store, referenceAdapter, {
      location: unknownCostRun(workspace.directory()).location,
    });
    store.restrict("protected by the project");
    expect(() => listProject(store)).toThrow(ProjectRestrictedError);
    await expect(
      inspectRun(store, { suite: "answers", key: { scheme: "native", runId: "delta-2030-03-08" } }),
    ).rejects.toBeInstanceOf(ProjectRestrictedError);
  });
});

describe("naming a run or assessment", () => {
  test("resolves a run key, a record id, and a unique id prefix", async () => {
    const store = workspace.open();
    const built = multiArmLiveRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: built.location });
    const [run] = store.listRuns();
    const id = run?.evidence?.id ?? "";
    const expected = {
      kind: "run",
      ref: { suite: "answers", key: { scheme: "native", runId: built.runId } },
    };
    expect(resolveSubject(store, built.runId)).toEqual(expected as never);
    expect(resolveSubject(store, `native:${built.runId}`)).toEqual(expected as never);
    expect(resolveSubject(store, id)).toEqual(expected as never);
    expect(resolveSubject(store, id.slice(0, 18))).toEqual(expected as never);

    const [assessment] = store.listAssessments();
    expect(resolveSubject(store, assessment?.id ?? "")).toEqual({
      kind: "assessment",
      id: assessment?.id,
    } as never);
  });

  test("says when nothing matches, and refuses to choose between a native and a legacy run of one name", async () => {
    const store = workspace.open();
    const native = writeFrameworkRun(workspace.directory(), {
      runId: "shared",
      scenarios: 1,
      repetitions: 1,
    });
    const legacy = writeLegacyRun(workspace.directory(), { runId: "shared" });
    await importFromAdapter(store, referenceAdapter, { location: native.location });
    await importFromAdapter(store, referenceAdapter, { location: legacy.location });

    expect(() => resolveSubject(store, "shared")).toThrow(AmbiguousSubjectError);
    expect(resolveSubject(store, "legacy:shared")).toMatchObject({
      kind: "run",
      ref: { key: { scheme: "legacy" } },
    });
    expect(resolveSubject(store, "native:shared")).toMatchObject({
      kind: "run",
      ref: { key: { scheme: "native" } },
    });
    expect(() => resolveSubject(store, "unknown-run")).toThrow(SubjectNotFoundError);
    expect(() => resolveSubject(store, "run:sha256:0000")).toThrow(SubjectNotFoundError);
  });

  test("can show a stored version of a run other than the first", async () => {
    const store = workspace.open();
    const built = writeFrameworkRun(workspace.directory(), { runId: "twice", scenarios: 1, repetitions: 1 });
    await importFromAdapter(store, referenceAdapter, { location: built.location });
    const altered = copySource(built.location, workspace.directory());
    alterSource(altered);
    // Changing the header makes a second version of the run record itself.
    const header = JSON.parse(readFileSync(`${altered}/run.json`, "utf8"));
    writeFileSync(`${altered}/run.json`, JSON.stringify({ ...header, question: "A different question" }));
    await importFromAdapter(store, referenceAdapter, { location: altered });

    const [summary] = store.listRuns();
    const versions = summary?.evidence?.versions ?? [];
    expect(versions).toHaveLength(2);
    const other = versions[1]?.id ?? "";
    const subject = resolveSubject(store, other);
    if (subject.kind !== "run") throw new Error("expected a run");
    const report = await inspectRun(
      store,
      subject.ref,
      subject.select === undefined ? {} : { select: subject.select },
    );
    expect(report.id).toBe(other as never);
    expect(report.question).toBe("A different question");
  });

  test("legacy runs have no arms to select", async () => {
    const store = workspace.open();
    const built = legacyRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: built.location });
    await expect(
      inspectRun(store, { suite: "legacy", key: { scheme: "legacy", runId: built.runId } }, { armId: "A0" }),
    ).rejects.toBeInstanceOf(UnknownArmError);
  });
});

describe("assessments", () => {
  test("report membership counts and what they supersede", async () => {
    const store = workspace.open();
    const built = reviewedRun(workspace.directory());
    await importFromAdapter(store, referenceAdapter, { location: built.location });
    const report = await inspectRun(
      store,
      { suite: "answers", key: { scheme: "native", runId: built.runId } },
      { armId: "A0-base" },
    );
    const byLabel = new Map(report.assessments.map((a) => [a.label, a]));
    expect(byLabel.get("original")?.membership).toMatchObject({ total: 10, original: 10, amended: 0 });
    expect(byLabel.get("original")?.supersedes).toBeNull();
    expect(byLabel.get("reviewed-1")?.membership).toMatchObject({ amended: 8, carriedForward: 2 });
    expect(byLabel.get("reviewed-1")?.supersedes).toEqual({
      id: byLabel.get("original")?.id as never,
      label: "original",
    });
  });
});
