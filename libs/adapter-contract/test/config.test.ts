import { describe, expect, test } from "bun:test";
import { ProjectConfigError, parseProjectConfig, validateProjectConfig } from "../src/index";

const valid = {
  version: 1,
  project: "demo-project",
  adapter: { module: "./assay/adapter.ts", export: "adapter", options: { suite: "answers" } },
  sources: [
    { name: "runs", location: "tmp/eval-runs" },
    { name: "archive", location: "/data/archive" },
  ],
};

describe("project configuration", () => {
  test("accepts a configuration that names an adapter module, a project, and source locations", () => {
    const result = validateProjectConfig(valid);
    expect(result.ok).toBe(true);
    expect(parseProjectConfig(valid).adapter.module).toBe("./assay/adapter.ts");
  });

  test("accepts the smallest configuration", () => {
    expect(
      validateProjectConfig({ version: 1, project: "p", adapter: { module: "pkg" }, sources: [] }).ok,
    ).toBe(true);
  });

  test("reports every problem with its path", () => {
    const result = validateProjectConfig({
      version: 2,
      project: "../escape",
      adapter: { module: " ", extra: true },
      sources: [{ name: "a", location: "x" }, { name: "a", location: "" }, "nope"],
      stray: 1,
    });
    if (result.ok) throw new Error("expected problems");
    expect(result.problems.map((p) => p.path).sort()).toEqual(
      [
        "adapter.extra",
        "adapter.module",
        "project",
        "sources[1].location",
        "sources[1].name",
        "sources[2]",
        "stray",
        "version",
      ].sort(),
    );
  });

  test("refuses something that is not an object, and throws a readable error when parsing", () => {
    expect(validateProjectConfig([]).ok).toBe(false);
    expect(validateProjectConfig(null).ok).toBe(false);
    expect(() => parseProjectConfig({ ...valid, project: "" })).toThrow(ProjectConfigError);
    expect(() => parseProjectConfig({ ...valid, project: "" })).toThrow(/project/);
  });

  test("keeps adapter options to plain JSON", () => {
    const result = validateProjectConfig({ ...valid, adapter: { module: "m", options: { n: Number.NaN } } });
    expect(result.ok).toBe(false);
  });
});
