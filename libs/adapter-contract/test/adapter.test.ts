import { describe, expect, test } from "bun:test";
import { known, missing } from "@assay/records";
import {
  CONTRACT_VERSION,
  IncompatibleContractError,
  InvalidAdapterError,
  UnsupportedSourceVersionError,
  defineAdapter,
  isUnsupportedSourceVersion,
  requireSupportedSourceVersion,
} from "../src/index";
import type { Adapter } from "../src/index";

const adapter = (rest: Partial<Adapter> = {}): Adapter => ({
  name: "demo-adapter",
  version: "1.0.0",
  contractVersion: CONTRACT_VERSION,
  system: "demo-framework",
  sourceVersions: ["1", "legacy"],
  capabilities: {
    operations: { import: { canSpend: false }, run: { canSpend: true, spendControl: "supported" } },
    origins: ["live", "mock"],
    capture: "incremental",
    scenarioDigestCovers: missing("the framework does not say what its hash covers"),
  },
  metrics: [
    { name: "gates_passed", unit: known("count"), direction: "higher_is_better", aggregation: "sum" },
  ],
  import: async () => ({ sourceVersion: "1", records: [] }),
  run: async () => ({
    outcome: "completed",
    locations: ["/runs/run-1"],
    summary: null,
    warnings: [],
    usage: { calls: 0, cost: { basis: "not_billed" } },
  }),
  ...rest,
});

describe("adapter declarations", () => {
  test("a well-formed adapter is accepted unchanged", () => {
    const declared = adapter();
    expect(defineAdapter(declared)).toBe(declared);
  });

  test("an adapter written against another contract version fails clearly", () => {
    let error: unknown;
    try {
      defineAdapter(adapter({ contractVersion: CONTRACT_VERSION + 1 }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(IncompatibleContractError);
    expect((error as Error).message).toContain("demo-adapter");
    expect((error as Error).message).toContain(`${CONTRACT_VERSION + 1}`);
    expect((error as Error).message).toContain(`${CONTRACT_VERSION}`);
  });

  test("a malformed declaration lists every problem", () => {
    const bad = adapter({
      run: undefined as never,
      sourceVersions: [],
      capabilities: {
        operations: { import: { canSpend: true as never } },
        origins: [],
        capture: "sometimes" as never,
        scenarioDigestCovers: known([]),
      },
      metrics: [
        { name: "m", unit: known("count"), direction: "unknown", aggregation: "none" },
        { name: "m", unit: known("count"), direction: "unknown", aggregation: "none" },
      ],
    });
    let caught: unknown;
    try {
      defineAdapter(bad);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InvalidAdapterError);
    expect((caught as InvalidAdapterError).problems).toHaveLength(6);
  });
});

describe("source versions", () => {
  test("a supported version is returned as text", () => {
    expect(requireSupportedSourceVersion(adapter(), 1)).toBe("1");
    expect(requireSupportedSourceVersion(adapter(), "legacy")).toBe("legacy");
  });

  test("an unknown or unstated version is refused explicitly", () => {
    for (const found of [2, "1.5", undefined]) {
      let caught: unknown;
      try {
        requireSupportedSourceVersion(adapter(), found);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(UnsupportedSourceVersionError);
      expect(isUnsupportedSourceVersion(caught)).toBe(true);
      expect((caught as Error).message).toContain("demo-adapter");
    }
    expect(isUnsupportedSourceVersion(new Error("other"))).toBe(false);
  });
});
