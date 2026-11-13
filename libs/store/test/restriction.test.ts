import { describe, expect, test } from "bun:test";
import { recordId } from "@assay/records";
import { ProjectRestrictedError } from "../src/index";
import type { RunRef, Store } from "../src/index";
import { unit } from "./fixtures";
import { useWorkspace } from "./helpers";

const workspace = useWorkspace();
const RUN: RunRef = { suite: "answers", key: { scheme: "native", runId: "run-1" } };
const REASON = "held-out labels are protected by the owning project";

describe("project access restriction", () => {
  test("blocks every way of reading restricted evidence and states the reason", () => {
    const store = workspace.open();
    const imported = unit();
    store.importRecords(imported.records);
    const observation = imported.observations[0];
    if (observation === undefined) throw new Error("fixture is empty");
    const id = recordId(observation);
    expect(store.listObservations({ run: RUN })).toHaveLength(4);

    store.restrict(REASON);

    const reads: Record<string, () => unknown> = {
      listSources: () => store.listSources(),
      listRuns: () => store.listRuns(),
      listObservations: () => store.listObservations({ run: RUN }),
      listEvaluations: () => store.listEvaluations(),
      listAssessments: () => store.listAssessments(),
      get: () => store.get(imported.run.key.runId),
      getVersion: () => store.getVersion(id),
      getRun: () => store.getRun(RUN),
      runStatus: () => store.runStatus(RUN),
      relations: () => store.relations(id),
      runOf: () => store.runOf(id),
      counts: () => store.counts(),
      requireAccess: () => store.requireAccess("export"),
    };
    for (const [name, read] of Object.entries(reads)) {
      let caught: unknown;
      try {
        read();
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(ProjectRestrictedError);
      expect((caught as ProjectRestrictedError).message, name).toContain(REASON);
      expect((caught as ProjectRestrictedError).project, name).toBe("demo");
    }
  });

  test("keeps the restriction readable, and lifting it restores access", () => {
    const store = workspace.open();
    store.importRecords(unit().records);
    expect(store.checkAccess("inspect")).toEqual({ allowed: true });

    store.restrict(REASON);
    expect(store.restriction()?.reason).toBe(REASON);
    expect(store.checkAccess("export")).toMatchObject({
      allowed: false,
      operation: "export",
      reason: REASON,
    });

    store.lift();
    expect(store.restriction()).toBeUndefined();
    expect(store.listObservations({ run: RUN })).toHaveLength(4);
  });

  test("applies to a handle that was already open when another handle set it", () => {
    const first = workspace.open();
    first.importRecords(unit().records);
    const second: Store = workspace.open(first.path);

    first.restrict(REASON);
    expect(() => second.listRuns()).toThrow(ProjectRestrictedError);
    // Imports are writes of evidence the caller already holds; they return no stored evidence.
    expect(second.importRecords(unit().records).stored).toBe(0);
  });

  test("needs a reason", () => {
    const store = workspace.open();
    expect(() => store.restrict("  ")).toThrow(RangeError);
    expect(store.restriction()).toBeUndefined();
  });
});
