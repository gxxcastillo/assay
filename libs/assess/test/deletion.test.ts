import { describe, expect, test } from "bun:test";
import { canonicalJson } from "@assay/records";
import { capturedTransform, placeCopies, referenceAdapter } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { ArtifactsNotVerifiedError, rescore } from "../src/index";
import { importRun, rescoreRequest } from "./support";

const workspace = useWorkspace("demo");

describe("a reassessment of outputs Assay holds", () => {
  test("reads the copies, and is refused as soon as one was deleted, saying deleted and not missing", async () => {
    const store = workspace.open();
    const { built, original } = await importRun(store, workspace.directory(), {}, capturedTransform);
    placeCopies(store, built.location);

    const outcome = await rescore(store, referenceAdapter, rescoreRequest(original, { label: "first" }));
    expect(outcome.evaluations).toBe(6);

    const run = { suite: "answers", key: { scheme: "native", runId: built.runId } } as const;
    const target = store.listObservations({ run })[0]?.record.outputs[0]?.artifact;
    if (target === undefined) throw new Error("no output");
    const before = canonicalJson(store.getVersion(original)?.record);
    store.deleteCopy(target, { reason: "asked to" });

    const error = await rescore(store, referenceAdapter, rescoreRequest(original, { label: "second" })).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ArtifactsNotVerifiedError);
    const problems = (error as ArtifactsNotVerifiedError).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ availability: "deleted" });
    expect(problems[0]?.reason).toContain("asked to");
    // Nothing was stored by the refused attempt, and the original assessment is as it was.
    expect(store.listAssessments({ run }).map((a) => a.record.label)).toEqual(["original", "first"]);
    expect(canonicalJson(store.getVersion(original)?.record)).toBe(before);
  });
});
