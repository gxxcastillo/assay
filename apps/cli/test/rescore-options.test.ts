import { describe, expect, test } from "bun:test";
import { CliError } from "../src/errors";
import { parseEvaluator } from "../src/rescore-options";

// How `--evaluator` is read: the last `@` separates a revision unless it opens a scoped id or sits
// inside the id.

describe("--evaluator", () => {
  test.each([
    ["gates", { id: "gates" }],
    ["gates@4", { id: "gates", revision: "4" }],
    ["@acme/judge", { id: "@acme/judge" }],
    ["@acme/judge@3", { id: "@acme/judge", revision: "3" }],
    ["@acme/judge@3.1-beta", { id: "@acme/judge", revision: "3.1-beta" }],
    ["  @acme/judge@3  ", { id: "@acme/judge", revision: "3" }],
    ["a@b@7", { id: "a@b", revision: "7" }],
  ])("%s is read as %j", (text, expected) => {
    expect(parseEvaluator(text)).toEqual(expected);
  });

  test.each(["", "@", "@3", "@acme", "@acme/", "gates@", "@acme/judge@", "@@x/y", "@4@5"])(
    "%j is not an evaluator, and says how to write one",
    (text) => {
      const error = (() => {
        try {
          return parseEvaluator(text);
        } catch (e) {
          return e;
        }
      })();
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).message).toContain("@<scope>/<name>@<revision>");
    },
  );
});
