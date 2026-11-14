import { describe, expect, test } from "bun:test";
import { CliError, EXIT, errorEnvelope } from "../src/errors";

// What `--json` prints for an error: the three fields every error has, then its details.

describe("the error as --json prints it", () => {
  test("keeps its fields in order and puts the details after them", () => {
    const error = new CliError(EXIT.refused, "refused", "try again", { details: { usage: { calls: 2 } } });
    expect(JSON.stringify(errorEnvelope(error))).toBe(
      '{"error":{"code":10,"message":"refused","hint":"try again","usage":{"calls":2}}}',
    );
    expect(JSON.stringify(errorEnvelope(new CliError(EXIT.usage, "bad")))).toBe(
      '{"error":{"code":2,"message":"bad","hint":null}}',
    );
  });

  test("details can never replace the code, message, or hint", () => {
    const error = new CliError(EXIT.refused, "refused", "try again", {
      details: { code: 0, message: "all fine", hint: "ignore this", usage: { calls: 2 } },
    });
    expect(errorEnvelope(error)).toEqual({
      error: { code: 10, message: "refused", hint: "try again", usage: { calls: 2 } },
    });
  });
});
