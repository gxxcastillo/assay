import { describe, expect, test } from "bun:test";
import { additionArtifactName, additionOfSource, additionSourceId } from "../src/index";

// Pairs that a joined-by-separator scheme would confuse with each other.
const PAIRS = [
  ["a", "b/c"],
  ["a/b", "c"],
  ["a", "b:c"],
  ["a:b", "c"],
  ["a", 'b","c'],
  ['a","b', "c"],
  ["a+b@c=d,e~f", "g"],
  ["a", "b+c@d=e,f~g"],
] as const;

describe("the names of an addition", () => {
  test("keep every pair apart, whatever separators its parts contain", () => {
    expect(new Set(PAIRS.map(([a, b]) => additionSourceId(a, b))).size).toBe(PAIRS.length);
    expect(new Set(PAIRS.map(([a, b]) => additionArtifactName(a, b))).size).toBe(PAIRS.length);
  });

  test("read the addition back from its source id, for its own execution only", () => {
    for (const [executionId, addition] of PAIRS) {
      const sourceId = additionSourceId(executionId, addition);
      expect(additionOfSource(sourceId, executionId)).toBe(addition);
      expect(additionOfSource(sourceId, `${executionId}x`)).toBeUndefined();
    }
  });

  test("recognize nothing else as an addition", () => {
    for (const sourceId of [
      "research-results:a",
      "research-results:research-results-addition:x",
      `research-results:${additionSourceId("a", "b")}`,
      "research-results-addition:",
      "research-results-addition:a/b",
      'research-results-addition:["a"]',
      'research-results-addition:["a",1]',
      'research-results-addition:["a","b","c"]',
      'research-results-addition:["a", "b"]',
      'research-results-addition:{"0":"a","1":"b"}',
    ]) {
      expect(additionOfSource(sourceId, "a")).toBeUndefined();
    }
  });
});
