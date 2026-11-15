import { describe, expect, test } from "bun:test";
import { canonicalJson, recordId } from "@assay/records";
import { directPopulation } from "@assay/testing";
import type { DirectTrial } from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { compare } from "../src/index";
import type { ComparisonPolicy } from "../src/index";
import { caseOf, flagsOf } from "./support";

// Evidence a comparison rests on can be deleted by the user. A deleted copy is unavailable evidence:
// what was judged on it can no longer be checked against it, so the cases it belongs to are not
// labelled, and the report says why. Everything else is still compared and still labelled.

const workspace = useWorkspace("demo");

const eager: ComparisonPolicy = {
  id: "eager",
  version: "1",
  criterion: ({ baseline, candidate }) => ({
    label:
      candidate.passed > baseline.passed
        ? "improved"
        : candidate.passed < baseline.passed
          ? "regressed"
          : "unchanged",
  }),
  metric: () => ({ direction: "higher_is_better" }),
};

const saved = (state: "passed" | "failed"): DirectTrial => ({ results: { g: state }, output: "captured" });

function setup() {
  const store = workspace.open();
  const base = directPopulation({
    runId: "base",
    cases: [
      { id: "kept", trials: [saved("failed")] },
      { id: "lost", trials: [saved("failed")] },
    ],
  });
  const cand = directPopulation({
    runId: "cand",
    cases: [
      { id: "kept", trials: [saved("passed")] },
      { id: "lost", trials: [saved("passed")] },
    ],
  });
  store.importRecords(base.records);
  store.importRecords(cand.records);
  return { store, base, cand };
}

/** Every stored version of every record of both runs, as the exact text stored. */
function stored(store: ReturnType<typeof setup>["store"]): string[] {
  return ["base", "cand"]
    .flatMap((runId) => {
      const run = { suite: "answers", key: { scheme: "native", runId } } as const;
      return [
        ...store.listObservations({ run }),
        ...store.listEvaluations({ run }),
        ...store.listAssessments({ run }),
      ];
    })
    .flatMap((e) => e.versions.map((v) => `${v.id} ${canonicalJson(store.getVersion(v.id)?.record)}`))
    .sort();
}

describe("a comparison whose evidence was deleted", () => {
  test("withholds the label of the cases that rested on it and labels the rest, without changing a record", () => {
    const { store, base, cand } = setup();
    const before = compare(store, base.assessment, cand.assessment, { policy: eager });
    expect(caseOf(before, "kept").label).toBe("improved");
    expect(caseOf(before, "lost").label).toBe("improved");
    expect(flagsOf(before, "evidence_deleted")).toEqual([]);
    const records = stored(store);

    const artifact = base.artifacts.find((a) => a.name.includes("/lost."));
    if (artifact === undefined) throw new Error("fixture is incomplete");
    store.deleteCopy(recordId(artifact));

    const after = compare(store, base.assessment, cand.assessment, { policy: eager });
    expect(stored(store)).toEqual(records);
    expect(flagsOf(after, "evidence_deleted")).toMatchObject([{ severity: "incomplete", side: "baseline" }]);
    expect(after.comparability.status).toBe("incomplete");
    // The case whose saved output is gone is not labelled, and says why; the other still is.
    expect(caseOf(after, "lost").label).toBeNull();
    expect(caseOf(after, "lost").labelWithheld).toMatch(/saved output was deleted/);
    expect(caseOf(after, "kept").label).toBe("improved");
    // Counts, tallies, and links are still reported.
    expect(caseOf(after, "lost").baseline?.repetitions.assessed).toBe(1);
  });

  test("does not label an aggregate metric either", () => {
    const store = workspace.open();
    const metric = (value: number) =>
      [
        {
          name: "pass-rate",
          unit: { state: "known", value: "ratio" },
          direction: "higher_is_better",
          aggregation: "rate",
          value: { state: "computed", value },
        },
      ] as const;
    const base = directPopulation({
      runId: "base",
      metrics: metric(0.5),
      cases: [{ id: "c", trials: [saved("failed")] }],
    });
    const cand = directPopulation({
      runId: "cand",
      metrics: metric(0.9),
      cases: [{ id: "c", trials: [saved("passed")] }],
    });
    store.importRecords(base.records);
    store.importRecords(cand.records);
    expect(compare(store, base.assessment, cand.assessment, { policy: eager }).metrics[0]?.label).toBe(
      "improved",
    );

    const artifact = cand.artifacts[0];
    if (artifact === undefined) throw new Error("fixture is incomplete");
    store.deleteCopy(recordId(artifact));
    const after = compare(store, base.assessment, cand.assessment, { policy: eager });
    expect(after.metrics[0]?.label).toBeNull();
    expect(after.metrics[0]?.labelWithheld).toMatch(/evidence_deleted/);
    expect(after.metrics[0]?.delta).toBeCloseTo(0.4);
  });
});
