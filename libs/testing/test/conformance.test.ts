import { describe, expect, test } from "bun:test";
import { isUnsupportedSourceVersion } from "@assay/adapter-contract";
import type { Adapter, ImportOutput, ImportRequest } from "@assay/adapter-contract";
import type { AnyRecord } from "@assay/records";
import { checkAdapter, referenceAdapter, referenceFixtures } from "../src/index";
import type { CheckName, CheckResult } from "../src/index";

// A conformance suite that cannot fail proves nothing, so these adapters are each wrong in one way
// and the suite has to say which.

const adapterWith = (change: (output: ImportOutput, request: ImportRequest) => ImportOutput): Adapter => ({
  ...referenceAdapter,
  import: async (request) => change(await referenceAdapter.import(request), request),
});

const mapRecords = (output: ImportOutput, change: (record: AnyRecord) => AnyRecord): ImportOutput => ({
  ...output,
  records: output.records.map(change),
});

const failures = (results: readonly CheckResult[]): CheckName[] =>
  results.filter((r) => !r.ok).map((r) => r.name);

describe("the conformance suite", () => {
  test("passes the reference adapter on every check", async () => {
    const results = await checkAdapter(referenceAdapter, referenceFixtures);
    expect(failures(results)).toEqual([]);
    expect(results.every((r) => !r.skipped)).toBe(true);
  });

  test("skips the conflict check when the fixtures cannot alter a source", async () => {
    const { alter: _alter, ...withoutAlter } = referenceFixtures;
    const results = await checkAdapter(referenceAdapter, withoutAlter);
    expect(failures(results)).toEqual([]);
    expect(results.filter((r) => r.skipped).map((r) => r.name)).toEqual([
      "keeps an altered copy as a conflict",
    ]);
  });

  test("catches an adapter that reads a source version it should refuse", async () => {
    const lenient: Adapter = {
      ...referenceAdapter,
      import: async (request) => {
        try {
          return await referenceAdapter.import(request);
        } catch (error) {
          if (isUnsupportedSourceVersion(error)) return { sourceVersion: "1", records: [] };
          throw error;
        }
      },
    };
    expect(failures(await checkAdapter(lenient, referenceFixtures))).toEqual([
      "refuses unknown source versions",
    ]);
  });

  test("catches evidence that depends on when it was imported", async () => {
    const clocked = adapterWith((output, request) =>
      mapRecords(output, (record) =>
        record.kind === "run"
          ? {
              ...record,
              warnings: [
                ...record.warnings,
                { code: "imported", message: `imported at ${request.importedAt}` },
              ],
            }
          : record,
      ),
    );
    expect(failures(await checkAdapter(clocked, referenceFixtures))).toEqual([
      "reimport is a no-op",
      "reads the same source from two locations as one execution",
      "emits the same records every time",
    ]);
  });

  test("catches evidence that depends on where the source was read from", async () => {
    const located = adapterWith((output, request) =>
      mapRecords(output, (record) =>
        record.kind === "run"
          ? { ...record, warnings: [...record.warnings, { code: "read_from", message: request.location }] }
          : record,
      ),
    );
    const failed = failures(await checkAdapter(located, referenceFixtures));
    expect(failed).toContain("reads the same source from two locations as one execution");
    expect(failed).toContain("emits the same records every time");
    expect(failed).not.toContain("reimport is a no-op");
  });

  test("catches records that are not valid", async () => {
    const invalid = adapterWith((output) =>
      mapRecords(output, (record) =>
        record.kind === "observation" ? ({ ...record, outcome: "exploded" } as never) : record,
      ),
    );
    expect(failures(await checkAdapter(invalid, referenceFixtures))).toContain("emits valid records");
  });

  test("catches a source identity that was lost", async () => {
    const lossy = adapterWith((output) => {
      const dropped = output.records.find((r) => r.kind === "observation");
      return { ...output, records: output.records.filter((r) => r !== dropped) };
    });
    expect(failures(await checkAdapter(lossy, referenceFixtures))).toContain("preserves source identities");
  });

  test("catches an adapter that does not declare what it emits", async () => {
    const undeclared: Adapter = {
      ...referenceAdapter,
      metrics: [],
      capabilities: { ...referenceAdapter.capabilities, origins: ["mock"] },
    };
    const result = (await checkAdapter(undeclared, referenceFixtures)).find(
      (r) => r.name === "keeps its records within its declaration",
    );
    expect(result?.ok).toBe(false);
    expect(result?.problems.join("\n")).toContain("not declared");
    expect(result?.problems.join("\n")).toContain("origin live");
  });

  test("catches an adapter written against another contract version", async () => {
    const stale: Adapter = { ...referenceAdapter, contractVersion: 99 };
    const [first] = await checkAdapter(stale, referenceFixtures, {
      only: ["declares a compatible contract and capabilities"],
    });
    expect(first?.ok).toBe(false);
    expect(first?.problems[0]).toContain("contract version");
  });

  test("catches an altered copy that is silently merged", async () => {
    // An adapter that looks only at the run header, and vouches for the source by that alone, cannot see the change.
    const blind = adapterWith((output) => ({
      ...output,
      records: output.records
        .filter((r) => r.kind === "source" || r.kind === "run")
        .map((r) => (r.kind === "source" ? { ...r, contentDigest: `sha256:${"0".repeat(64)}` as const } : r)),
    }));
    const failed = failures(await checkAdapter(blind, { ...referenceFixtures }));
    expect(failed).toContain("keeps an altered copy as a conflict");
  });
});
