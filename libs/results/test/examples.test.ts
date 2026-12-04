import { describe, expect, test } from "bun:test";
import { readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { observationOrigin, isIndependentRepetition, recordId, validateRecord } from "@assay/records";
import type { AnyRecord } from "@assay/records";
import { importFromAdapter } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { readingStudy } from "../examples/declarations";
import { findResults, importResults } from "../src/index";
import { EXAMPLES, copyExample, exampleAdapter, listing, readManifest } from "./support";
import type { ExampleName } from "./support";

const workspace = useWorkspace("demo");
const importedAt = "2026-04-01T00:00:00Z";

const records = async (directory: string, name: ExampleName): Promise<readonly AnyRecord[]> =>
  (await importResults({ project: "demo", location: directory, importedAt }, EXAMPLES[name])).records;

type OfKind<K extends AnyRecord["kind"]> = Extract<AnyRecord, { readonly kind: K }>;

const ofKind = <K extends AnyRecord["kind"]>(all: readonly AnyRecord[], kind: K): OfKind<K>[] =>
  all.filter((record) => record.kind === kind) as OfKind<K>[];

/** Every file under a directory with its bytes and modification time. */
const snapshot = (directory: string): [string, string, number][] =>
  (readdirSync(directory, { recursive: true }) as string[])
    .sort()
    .filter((path) => statSync(join(directory, path)).isFile())
    .map((path) => [path, listing(directory, path).digest, statSync(join(directory, path)).mtimeMs]);

describe.each(Object.keys(EXAMPLES) as ExampleName[])("the %s example", (name) => {
  test("maps to records of the current schema, which a real store accepts, without touching the source", async () => {
    const directory = copyExample(workspace, name);
    const before = snapshot(directory);
    const all = await records(directory, name);

    for (const record of all) expect(validateRecord(record)).toMatchObject({ ok: true });
    expect(all.every((record) => record.schemaVersion === 1)).toBe(true);
    const store = workspace.open();
    const report = await importFromAdapter(store, exampleAdapter(EXAMPLES[name]), { location: directory });
    expect(report).toMatchObject({ sourceVersion: "research-results/1", conflicts: 0 });
    expect(snapshot(directory)).toEqual(before);
  });
});

describe("per-case results", () => {
  test("make one observation per arm and case, one evaluation per scoring rule, and a population per assessment", async () => {
    const all = await records(copyExample(workspace, "per-case"), "per-case");
    const observations = ofKind(all, "observation");
    const assessments = ofKind(all, "assessment");

    expect(observations.map((o) => ({ ...o.key, outcome: o.outcome }))).toContainEqual(
      expect.objectContaining({ armId: "model-a/independent", scenarioId: "q3/w2+w3", outcome: "failed" }),
    );
    expect(observations).toHaveLength(6);
    expect(ofKind(all, "evaluation")).toHaveLength(10);
    expect(assessments.map((a) => [a.armId, a.label, a.expectedTrials, a.members.length])).toEqual([
      ["model-a/shared", "strict", { state: "known", value: 3 }, 3],
      ["model-a/shared", "lenient", { state: "known", value: 3 }, 3],
      ["model-a/independent", "strict", { state: "known", value: 3 }, 2],
      ["model-a/independent", "lenient", { state: "known", value: 3 }, 2],
    ]);
    expect(assessments[0]?.metrics.map((m) => [m.name, m.value])).toEqual([
      ["casesExact", { state: "computed", value: 2 }],
      ["casesCited", { state: "computed", value: 3 }],
      ["casesInScope", { state: "computed", value: 3 }],
    ]);
    expect(assessments[0]?.evaluator.scorerCommit).toEqual({
      state: "known",
      value: expect.stringMatching(/^sha256:/),
    });
  });

  test("record no calls and no reuse: origin none, each observation an independent repetition", async () => {
    const all = await records(copyExample(workspace, "per-case"), "per-case");
    for (const observation of ofKind(all, "observation")) {
      expect(observation.calls).toEqual([]);
      expect(observation.derivedFrom).toBeUndefined();
      expect(observationOrigin(observation)).toBe("none");
      expect(isIndependentRepetition(observation)).toBe(true);
    }
  });

  test("keep the producer's notes out of every record", async () => {
    const directory = copyExample(workspace, "per-case");
    expect(readManifest(directory).notes[0]).toContain("worked out afterwards");
    expect(JSON.stringify(await records(directory, "per-case"))).not.toContain("worked out afterwards");
  });

  test("attach the evidence a case names as its outputs, and warn about what the run does not show", async () => {
    const all = await records(copyExample(workspace, "per-case"), "per-case");
    const names = new Map(ofKind(all, "artifact").map((a) => [recordId(a), a.name]));

    expect(ofKind(all, "observation")[0]?.outputs.map((o) => [o.role, names.get(o.artifact)])).toEqual([
      ["answers", "evidence/answers.jsonl"],
      ["readings", "evidence/readings-by-case.jsonl"],
    ]);
    expect([...names.values()]).toContain("cases.jsonl");
    expect([...names.values()]).toContain("research-results.json");
    expect(ofKind(all, "run")[0]?.warnings.map((w) => w.code)).toEqual([
      "assembled_after_execution",
      "no_calls_recorded",
      "shared_histories",
    ]);
    expect(ofKind(all, "run")[0]?.sourceState.commit).toEqual({
      state: "missing",
      reason: "not captured when the run was made",
    });
  });
});

describe("totals only", () => {
  test("make assessments with no members and no expected trials, and say so", async () => {
    const all = await records(copyExample(workspace, "aggregate-only"), "aggregate-only");

    expect(ofKind(all, "observation")).toEqual([]);
    expect(ofKind(all, "evaluation")).toEqual([]);
    for (const assessment of ofKind(all, "assessment")) {
      expect(assessment.members).toEqual([]);
      expect(assessment.expectedTrials.state).toBe("missing");
    }
    expect(ofKind(all, "run")[0]?.warnings.map((w) => w.code)).toEqual([
      "per_case_data_unavailable",
      "no_calls_recorded",
    ]);
    expect(ofKind(all, "run")[0]?.scenarioDigestCovers.state).toBe("missing");
  });

  test("keep denominators as metrics of their own and uncomputable apart from zero", async () => {
    const all = await records(copyExample(workspace, "aggregate-only"), "aggregate-only");
    const constant = ofKind(all, "assessment").find((a) => a.armId === "always-keep");

    expect(constant?.metrics.map((m) => [m.name, m.value])).toEqual([
      ["correct", { state: "computed", value: 45 }],
      ["rankingAuc", { state: "uncomputable", reason: "every item received the same score" }],
      ["keptInTopK", { state: "computed", value: 17 }],
      ["shuffledLabelAccuracy", { state: "computed", value: 0.375 }],
      ["itemsPredicted", { state: "computed", value: 120 }],
      ["itemsRanked", { state: "computed", value: 120 }],
      ["itemsKept", { state: "computed", value: 45 }],
    ]);
    expect(constant?.settings).toMatchObject({
      context: { population: "invented-panel-v2" },
      protocol: { folds: "leave-one-batch-out", shuffleSeeds: [1, 2, 3] },
    });
  });
});

describe("finding the source", () => {
  test("accepts the directory or the manifest, and nothing else", () => {
    const directory = copyExample(workspace, "per-case");

    expect(findResults(directory)).toBe(directory);
    expect(findResults(join(directory, "research-results.json"))).toBe(directory);
    expect(findResults(join(directory, "cases.jsonl"))).toBeUndefined();
    expect(findResults(workspace.directory())).toBeUndefined();
  });

  test("refuses a directory that also holds another source the adapter reads", () => {
    const directory = copyExample(workspace, "per-case");
    writeFileSync(join(directory, "run.json"), "{}");

    expect(() => findResults(directory, { otherSources: ["run.json"] })).toThrow("ambiguous_source");
    // Naming the manifest itself says which one is meant.
    expect(findResults(join(directory, "research-results.json"), { otherSources: ["run.json"] })).toBe(
      directory,
    );
  });

  test("reads the manifest only under its own name", async () => {
    const directory = copyExample(workspace, "per-case");
    renameSync(join(directory, "research-results.json"), join(directory, "results.json"));

    expect(findResults(join(directory, "results.json"))).toBeUndefined();
    await expect(
      importResults({ project: "demo", location: directory, importedAt }, readingStudy),
    ).rejects.toThrow("unreadable_file");
  });

  test("states the same records wherever the directory is", async () => {
    const first = await records(copyExample(workspace, "per-case"), "per-case");
    const second = await records(copyExample(workspace, "per-case"), "per-case");

    expect(second.map((r) => recordId(r))).toEqual(first.map((r) => recordId(r)));
  });
});
