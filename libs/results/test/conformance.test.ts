import { describe, expect, test } from "bun:test";
import { copyFileSync, cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerConformance } from "@assay/testing/conformance";
import { useWorkspace } from "@assay/testing/workspace";
import { importFromAdapter } from "@assay/testing";
import { readingStudy, tastingTest } from "../examples/declarations";
import { EXAMPLES, copyExample, editManifest, exampleAdapter, listing, readManifest } from "./support";
import type { ExampleName } from "./support";

const example = (name: ExampleName, directory: string): string => {
  const location = join(directory, name);
  cpSync(join(import.meta.dir, "..", "examples", name), location, { recursive: true });
  return location;
};

const unsupported = (name: ExampleName) => (directory: string) => {
  const location = example(name, directory);
  editManifest(location, (m) => (m.formatVersion = "research-results/2"));
  return location;
};

const perCaseManifest = readManifest(join(import.meta.dir, "..", "examples", "per-case"));

registerConformance(exampleAdapter(readingStudy), {
  valid(directory) {
    const executionId = perCaseManifest.executionId as string;
    const cases = ["q1/w1+w2", "q2/w1", "q3/w2+w3"];
    return {
      location: example("per-case", directory),
      runs: [{ scheme: "native", runId: executionId }],
      observations: ["model-a/shared", "model-a/independent"].flatMap((armId) =>
        cases.map((scenarioId) => ({
          scheme: "native" as const,
          runId: executionId,
          armId,
          scenarioId,
          repetition: 0,
        })),
      ),
    };
  },
  unsupportedVersion: unsupported("per-case"),
  alter(location) {
    // A producer that rewrote saved evidence and listed it again: the same execution, other bytes.
    writeFileSync(join(location, "evidence", "answers.jsonl"), "{}\n");
    editManifest(location, (m) => {
      m.artifacts[0] = { role: "answers", ...listing(location, "evidence/answers.jsonl") };
    });
  },
});

registerConformance(exampleAdapter(tastingTest), {
  valid(directory) {
    return {
      location: example("aggregate-only", directory),
      runs: [{ scheme: "native", runId: "tasting-20260315T140000Z" }],
      observations: [],
    };
  },
  unsupportedVersion: unsupported("aggregate-only"),
  alter(location) {
    editManifest(location, (m) => (m.assessments[1].metrics[0].value.value = 79));
  },
});

const workspace = useWorkspace("demo");

describe.each(Object.keys(EXAMPLES) as ExampleName[])("the %s example imported again", (name) => {
  test("is a conflict when the manifest changed, down to a note", async () => {
    const store = workspace.open();
    const adapter = exampleAdapter(EXAMPLES[name]);
    const directory = copyExample(workspace, name);
    await importFromAdapter(store, adapter, { location: directory });

    editManifest(directory, (m) => (m.notes = ["a later note"]));
    const again = await importFromAdapter(store, adapter, { location: directory });

    expect(again.conflicts).toBeGreaterThan(0);
  });

  test("is refused when a listed file changed and the manifest did not", async () => {
    const store = workspace.open();
    const adapter = exampleAdapter(EXAMPLES[name]);
    const directory = copyExample(workspace, name);
    await importFromAdapter(store, adapter, { location: directory });
    const before = store.counts();
    const [file] = readManifest(directory).artifacts;
    copyFileSync(join(directory, "research-results.json"), join(directory, file.path));

    await expect(importFromAdapter(store, adapter, { location: directory })).rejects.toThrow(
      "research results refused",
    );
    expect(store.counts()).toEqual(before);
  });
});
