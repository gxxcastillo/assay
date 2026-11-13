import { describe, expect, test } from "bun:test";
import {
  compareEvidence,
  contentDigest,
  evidenceContent,
  identityKey,
  parseRecord,
  recordId,
  recordReferences,
  runIdentityKey,
} from "../src/index";
import { artifact, digestOf, legacyRun, observation, run, source } from "./fixtures";

describe("record ids and digests", () => {
  test("survive a trip through JSON text unchanged", () => {
    const original = observation();
    const reread = parseRecord(JSON.parse(JSON.stringify(original)));
    expect(recordId(reread)).toBe(recordId(original));
  });

  test("name the kind and the content digest", () => {
    const o = observation();
    expect(recordId(o)).toBe(`observation:${contentDigest(o)}`);
  });

  test("do not change when the same artifact is found at another location", () => {
    const canonical = artifact({ locator: "runs/run-2026-01-05/response.json" });
    const copy = artifact({ locator: "snapshots/2026-02-01/run-2026-01-05/response.json" });
    expect(recordId(copy)).toBe(recordId(canonical));
    expect(compareEvidence(canonical, copy)).toBe("identical");
  });

  test("do not change with import-attempt metadata or the link to the import", () => {
    const first = source();
    const again = source({
      locator: "elsewhere/run-2026-01-05",
      attempt: {
        importedAt: "2026-03-01T08:30:00+01:00",
        adapter: { name: "demo-adapter", version: "1.1.0" },
      },
    });
    expect(recordId(again)).toBe(recordId(first));
    expect(compareEvidence(first, again)).toBe("identical");

    const linked = observation({ source: recordId(first) });
    expect(recordId(linked)).toBe(recordId(observation()));
  });

  test("the evidence content leaves out exactly what the digest leaves out", () => {
    const first = source();
    const again = source({ locator: "elsewhere/run-2026-01-05" });
    expect(evidenceContent(again)).toEqual(evidenceContent(first));
    expect(Object.keys(evidenceContent(first))).not.toContain("locator");
    expect(Object.keys(evidenceContent(first))).not.toContain("attempt");
    expect(Object.keys(evidenceContent(first))).toContain("contentDigest");
  });

  test("change when the evidence changes", () => {
    const original = artifact();
    const altered = artifact({ contentDigest: digestOf("f") });
    expect(recordId(altered)).not.toBe(recordId(original));
    expect(compareEvidence(original, altered)).toBe("conflict");

    const changedCall = observation({ outcome: "failed", error: "timeout" });
    expect(compareEvidence(observation(), changedCall)).toBe("conflict");
  });
});

describe("identity", () => {
  test("is the observation key, not the content or a generated id", () => {
    const a = observation();
    const sameKeyOtherContent = observation({ outcome: "skipped" });
    expect(identityKey(sameKeyOtherContent)).toBe(identityKey(a));

    const otherRepetition = observation({
      key: { scheme: "native", runId: "run-2026-01-05", armId: "baseline", scenarioId: "s1", repetition: 1 },
    });
    const otherArm = observation({
      key: { scheme: "native", runId: "run-2026-01-05", armId: "candidate", scenarioId: "s1", repetition: 0 },
    });
    expect(compareEvidence(a, otherRepetition)).toBe("unrelated");
    expect(compareEvidence(a, otherArm)).toBe("unrelated");
  });

  test("keeps a legacy run apart from a native run with the same directory name", () => {
    const native = run({ key: { scheme: "native", runId: "2025-12-01-extraction" }, suite: "extraction" });
    const legacy = legacyRun();
    expect(legacy.key.runId).toBe(native.key.runId);
    expect(compareEvidence(native, legacy)).toBe("unrelated");
  });

  test("names a legacy case by project, the legacy marker, run directory, and case key", () => {
    const a = observation({
      suite: "extraction",
      key: { scheme: "legacy", runId: "2025-12-01-extraction", caseKey: "invoice 4" },
    });
    const sameCaseOtherSuiteGuess = observation({
      suite: "documents",
      key: { scheme: "legacy", runId: "2025-12-01-extraction", caseKey: "invoice 4" },
    });
    expect(identityKey(sameCaseOtherSuiteGuess)).toBe(identityKey(a));
  });

  test("treats the same run imported twice as one, and a content change as a conflict", () => {
    const canonical = run({ source: recordId(source()) });
    const importedFromCopy = run({ source: recordId(source({ contentDigest: digestOf("b") })) });
    expect(compareEvidence(canonical, importedFromCopy)).toBe("identical");

    const edited = run({ warnings: [] });
    expect(compareEvidence(canonical, edited)).toBe("conflict");
  });
});

describe("run identity", () => {
  test("is the same whether named by the run record or by the pieces an observation holds", () => {
    const r = run();
    expect(runIdentityKey(r.project, r.suite, r.key)).toBe(identityKey(r));
    const legacy = legacyRun();
    expect(runIdentityKey(legacy.project, "any suite", legacy.key)).toBe(identityKey(legacy));
  });
});

describe("references", () => {
  test("list the exact versions a record points at and none of the logical keys", () => {
    const src = recordId(source());
    const art = recordId(artifact());
    const obs = observation({ source: src, outputs: [{ role: "response", artifact: art }] });
    expect(recordReferences(obs)).toEqual([
      { relation: "source", id: src },
      { relation: "output", id: art },
    ]);
    expect(recordReferences(source())).toEqual([]);
    expect(recordReferences(run())).toEqual([]);
  });
});
