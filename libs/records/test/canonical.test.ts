import { describe, expect, test } from "bun:test";
import { canonicalJson, digestJson } from "../src/index";

describe("canonical JSON", () => {
  test("is the same text however the object was built", () => {
    const first = { b: { d: true, c: null }, a: [1, "x"] };
    const second = JSON.parse('{"a":[1,"x"],"b":{"c":null,"d":true}}');
    expect(canonicalJson(first)).toBe('{"a":[1,"x"],"b":{"c":null,"d":true}}');
    expect(canonicalJson(second)).toBe(canonicalJson(first));
  });

  test("keeps array order, which is meaningful", () => {
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });

  test("omits members that are undefined, as JSON does", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  test("refuses values JSON cannot carry faithfully instead of altering them", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
    expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => canonicalJson([undefined])).toThrow();
    expect(() => canonicalJson({ at: new Date(0) })).toThrow();
    expect(() => canonicalJson({ big: 1n })).toThrow();
  });
});

describe("digests", () => {
  test("are the SHA-256 of the canonical text, so they can be reproduced outside this library", () => {
    expect(digestJson({ a: 1 })).toBe(
      "sha256:015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862",
    );
    expect(digestJson({ b: { d: true, c: null }, a: [1, "x"] })).toBe(
      "sha256:800353e95fd8ae2d13f2b04aa4978b34020d878b94063d923f8995a7558e410e",
    );
  });

  test("differ when content differs", () => {
    expect(digestJson({ a: 1 })).not.toBe(digestJson({ a: 2 }));
  });
});
