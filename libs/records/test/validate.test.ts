import { describe, expect, test } from "bun:test";
import type { AnyRecord, Issue } from "../src/index";
import {
  RecordValidationError,
  SCHEMA_VERSIONS,
  identityKey,
  known,
  missing,
  parseRecord,
  recordId,
  validateRecord,
} from "../src/index";
import { artifact, assessment, evaluation, legacyRun, observation, run, source } from "./fixtures";

function issuesFor(input: unknown): readonly Issue[] {
  const result = validateRecord(input);
  if (result.ok) throw new Error("expected the record to be refused");
  return result.issues;
}

/** What a reader gets after writing the record to disk and reading it back. */
const viaJson = (record: unknown): unknown => JSON.parse(JSON.stringify(record));

describe("valid records", () => {
  test("every kind passes after a trip through JSON text", () => {
    const obs = observation();
    const ev = evaluation(obs);
    const records: AnyRecord[] = [
      source(),
      run(),
      legacyRun(),
      obs,
      artifact(),
      ev,
      assessment([{ trial: ev.trial, evaluation: recordId(ev), basis: "original" }]),
    ];
    for (const record of records) {
      const result = validateRecord(viaJson(record));
      expect(result.ok).toBe(true);
    }
  });

  test("an optional field holding undefined is absent, while a required or unknown one still fails", () => {
    expect(validateRecord({ ...artifact(), mediaType: undefined }).ok).toBe(true);
    expect(issuesFor({ ...artifact(), name: undefined }).map((i) => [i.path, i.code])).toEqual([
      ["name", "invalid_type"],
    ]);
    expect(issuesFor({ ...artifact(), surprise: undefined }).map((i) => [i.path, i.code])).toEqual([
      ["surprise", "unknown_field"],
    ]);
  });

  test("legacy runs state each absent field as missing, with the reason", () => {
    const legacy = parseRecord(viaJson(legacyRun())) as ReturnType<typeof legacyRun>;
    expect(legacy.sourceState.commit).toEqual(missing("legacy run has no run header"));
    expect(legacy.configuration.state).toBe("missing");
  });

  test("a metric that could not be computed is not the same as zero", () => {
    const zero = evaluation(observation());
    const uncomputable = evaluation(observation(), {
      metrics: [
        {
          name: "gatesPassed",
          unit: known("count"),
          direction: "higher_is_better",
          aggregation: "count",
          value: { state: "uncomputable", reason: "no gates were defined" },
        },
      ],
    });
    expect(validateRecord(viaJson(uncomputable)).ok).toBe(true);
    expect(recordId(uncomputable)).not.toBe(recordId(zero));

    const noReason = structuredClone(uncomputable) as unknown as {
      metrics: { value: { reason?: string } }[];
    };
    delete noReason.metrics[0]?.value.reason;
    expect(issuesFor(noReason).map((i) => i.path)).toContain("metrics[0].value.reason");
  });
});

describe("refusals", () => {
  test("names every problem with its path", () => {
    const broken = viaJson(observation()) as Record<string, unknown>;
    delete broken.project;
    broken.scenarioDigest = "not a digest";
    broken.surprise = true;
    const issues = issuesFor(broken);
    expect(issues.map((i) => [i.path, i.code])).toEqual(
      expect.arrayContaining([
        ["project", "missing_field"],
        ["scenarioDigest", "invalid_type"],
        ["surprise", "unknown_field"],
      ]),
    );
  });

  test("rejects blank text, so absence has to be stated as missing", () => {
    expect(issuesFor({ ...source(), locator: "  " }).map((i) => i.path)).toEqual(["locator"]);
    expect(
      issuesFor({ ...legacyRun(), dataset: { state: "missing", reason: "" } }).map((i) => i.path),
    ).toEqual(["dataset.reason"]);
  });

  test("rejects timestamps that name no real moment instead of rolling them over", () => {
    const at = (value: string) => run({ startedAt: known(value) });
    for (const real of ["2024-02-29T00:00:00Z", "2026-01-05T09:00:00.123Z", "2026-03-01T08:30:00+01:00"]) {
      expect(validateRecord(viaJson(at(real))).ok).toBe(true);
    }
    for (const bogus of [
      "2024-02-30T00:00:00Z",
      "2025-02-29T00:00:00Z",
      "2024-04-31T00:00:00Z",
      "2024-13-01T00:00:00Z",
      "2024-01-01T24:00:00Z",
      "2024-01-01T00:60:00Z",
      "2024-01-01T00:00:00+24:00",
    ]) {
      expect(issuesFor(viaJson(at(bogus))).map((i) => i.path)).toEqual(["startedAt.value"]);
    }
  });

  test("requires an error on a failed observation", () => {
    expect(issuesFor(observation({ outcome: "failed" })).map((i) => i.path)).toEqual(["error"]);
  });

  test("never lets a mock or replay call bill, and unknown cost stays distinct from zero", () => {
    const billedMock = observation({
      calls: [{ sequence: 0, origin: "mock", status: "succeeded", cost: { basis: "billed", usd: 0 } }],
    });
    expect(issuesFor(billedMock).map((i) => i.path)).toEqual(["calls[0].cost"]);

    const unknownCost = observation({
      calls: [
        {
          sequence: 0,
          origin: "live",
          status: "unknown",
          cost: { basis: "unknown", reason: "dispatched; outcome never recorded" },
        },
      ],
    });
    expect(validateRecord(viaJson(unknownCost)).ok).toBe(true);

    const negative = observation({
      calls: [{ sequence: 0, origin: "live", status: "succeeded", cost: { basis: "billed", usd: -1 } }],
    });
    expect(issuesFor(negative).map((i) => i.path)).toEqual(["calls[0].cost.usd"]);
  });

  test("ties replay calls to the observation they derive from", () => {
    const replayCall = {
      sequence: 0,
      origin: "replay",
      status: "succeeded",
      cost: { basis: "not_billed" },
    } as const;
    const original = observation();
    expect(issuesFor(observation({ calls: [replayCall] })).map((i) => i.path)).toEqual(["derivedFrom"]);
    const replayed = observation({ calls: [replayCall], derivedFrom: recordId(original) });
    expect(validateRecord(viaJson(replayed)).ok).toBe(true);
  });

  test("requires call sequence numbers to increase", () => {
    const call = { origin: "live", status: "succeeded", cost: { basis: "billed", usd: 1 } } as const;
    const out = observation({
      calls: [
        { sequence: 1, ...call },
        { sequence: 1, ...call },
      ],
    });
    expect(issuesFor(out).map((i) => i.path)).toEqual(["calls[1].sequence"]);
  });

  test("requires model and prompt provenance from an ai evaluator", () => {
    const obs = observation();
    const aiJudge = evaluation(obs, {
      evaluator: { id: "judge", revision: "1", kind: "ai", scorerCommit: missing("not tracked") },
    });
    expect(issuesFor(aiJudge).map((i) => i.path)).toEqual(["evaluator.model", "evaluator.prompt"]);
  });

  test("refuses a population that holds a trial twice or out of order", () => {
    const a = evaluation(observation());
    const b = evaluation(
      observation({
        key: {
          scheme: "native",
          runId: "run-2026-01-05",
          armId: "baseline",
          scenarioId: "s2",
          repetition: 0,
        },
      }),
    );
    const [first, second] = [a, b].sort((x, y) => (x.trial < y.trial ? -1 : 1)) as [typeof a, typeof b];
    const member = (e: typeof a) => ({ trial: e.trial, evaluation: recordId(e), basis: "original" as const });

    expect(validateRecord(viaJson(assessment([member(first), member(second)]))).ok).toBe(true);
    expect(issuesFor(assessment([member(second), member(first)])).map((i) => i.path)).toEqual([
      "members[1].trial",
    ]);
    expect(issuesFor(assessment([member(first), member(first)])).map((i) => i.path)).toEqual([
      "members[1].trial",
    ]);
  });

  test("only a population that supersedes another may hold amended or carried-forward members", () => {
    const ev = evaluation(observation());
    const amended = [{ trial: ev.trial, evaluation: recordId(ev), basis: "amended" as const }];
    expect(issuesFor(assessment(amended)).map((i) => i.path)).toEqual(["supersedes"]);

    const original = assessment([{ trial: ev.trial, evaluation: recordId(ev), basis: "original" }]);
    const reviewed = assessment(amended, { label: "reviewed-1", supersedes: recordId(original) });
    expect(validateRecord(viaJson(reviewed)).ok).toBe(true);
    expect(identityKey(reviewed)).not.toBe(identityKey(original));
  });

  test("does not let a population claim more members than trials it could cover", () => {
    const ev = evaluation(observation());
    const crowded = assessment([{ trial: ev.trial, evaluation: recordId(ev), basis: "original" }], {
      expectedTrials: known(0),
    });
    expect(issuesFor(crowded).map((i) => i.path)).toEqual(["expectedTrials"]);
  });
});

describe("schema versions", () => {
  test("every kind is written at an explicit version", () => {
    for (const record of [
      source(),
      run(),
      observation(),
      artifact(),
      evaluation(observation()),
      assessment([]),
    ]) {
      expect(record.schemaVersion).toBe(SCHEMA_VERSIONS[record.kind]);
    }
  });

  test("a record from a newer or older version is refused clearly, not interpreted", () => {
    for (const version of [0, 2, "1", null]) {
      const issues = issuesFor({ ...run(), schemaVersion: version });
      expect(issues).toHaveLength(1);
      expect(issues[0]?.code).toBe("unsupported_schema_version");
      expect(issues[0]?.message).toContain("run schemaVersion");
      expect(issues[0]?.message).toContain("supported: 1");
    }
  });

  test("a newer record is refused even where the old shape would not fit", () => {
    const future = { kind: "observation", schemaVersion: 2, somethingNew: { shape: true } };
    expect(issuesFor(future).map((i) => i.code)).toEqual(["unsupported_schema_version"]);
  });

  test("a record without a version, with an unknown kind, or that is not an object is refused", () => {
    const { schemaVersion: _omitted, ...unversioned } = run();
    expect(issuesFor(unversioned)).toEqual([
      expect.objectContaining({ path: "schemaVersion", code: "missing_field" }),
    ]);
    expect(issuesFor({ kind: "comparison", schemaVersion: 1 })[0]?.code).toBe("unknown_kind");
    expect(issuesFor({ schemaVersion: 1 })[0]?.code).toBe("missing_field");
    expect(issuesFor("run")[0]?.code).toBe("invalid_type");
    expect(issuesFor(null)[0]?.code).toBe("invalid_type");
  });

  test("parseRecord throws an error that carries the issues", () => {
    try {
      parseRecord({ ...run(), schemaVersion: 9 });
      throw new Error("expected parseRecord to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RecordValidationError);
      expect((error as RecordValidationError).issues[0]?.code).toBe("unsupported_schema_version");
      expect((error as RecordValidationError).message).toContain("schemaVersion 9");
    }
  });
});

describe("the attempt record of a reassessment", () => {
  const basis = `assessment:sha256:${"1".repeat(64)}`;
  const artifactId = `artifact:sha256:${"2".repeat(64)}`;
  const withOperation = (operation: unknown) => {
    const base = source();
    return { ...base, attempt: { ...base.attempt, operation } };
  };
  const operation = {
    name: "assess",
    basis,
    decision: "allowed",
    destination: { kind: "local" },
    spend: { state: "not_required" },
    artifacts: [artifactId],
  };

  test("states the operation, the gate's decision and grounds, the artifacts verified, and usage", () => {
    expect(validateRecord(withOperation(operation)).ok).toBe(true);
    const spending = withOperation({
      ...operation,
      destination: { kind: "hosted", name: "judge-cloud", optedIn: true },
      spend: { state: "authorized", control: "supported", capUsd: 2 },
      usage: { calls: 3, inputTokens: 900, outputTokens: 30, cost: { basis: "billed", usd: 0.01 } },
    });
    expect(validateRecord(viaJson(spending)).ok).toBe(true);
  });

  test("an import has none, and one is optional so earlier sources stay valid", () => {
    expect(validateRecord(source()).ok).toBe(true);
  });

  test("refuses a record that says anything but that the gate allowed it", () => {
    for (const bad of [
      { ...operation, decision: "refused" },
      { ...operation, destination: { kind: "hosted", name: "judge-cloud", optedIn: false } },
      { ...operation, spend: { state: "authorized", control: "unsupported" } },
      { ...operation, basis: artifactId },
      { ...operation, usage: { calls: -1, cost: { basis: "not_billed" } } },
    ]) {
      expect(validateRecord(withOperation(bad)).ok).toBe(false);
    }
  });

  test("is attempt metadata: it takes no part in the source's digest", () => {
    expect(recordId(source())).toBe(recordId(withOperation(operation) as never));
  });
});

describe("the attempt record of a delegated run", () => {
  const withOperation = (operation: unknown) => {
    const base = source();
    return { ...base, attempt: { ...base.attempt, operation } };
  };
  const mock = {
    name: "run",
    mode: "mock",
    outcome: "completed",
    decision: "allowed",
    destination: { kind: "local" },
    spend: { state: "not_required" },
    usage: { calls: 4, cost: { basis: "not_billed" } },
  };

  test("states the mode, how the runner ended, the gate's grounds, and usage", () => {
    expect(validateRecord(withOperation(mock)).ok).toBe(true);
    const live = {
      ...mock,
      mode: "live",
      outcome: "interrupted",
      spend: { state: "authorized", control: "supported", capUsd: 1 },
      usage: { calls: 2, cost: { basis: "unknown", reason: "one call has no recorded cost" } },
    };
    expect(validateRecord(viaJson(withOperation(live))).ok).toBe(true);
    const replay = { ...mock, mode: "replay", replayFrom: ["/runs/orig"] };
    expect(validateRecord(withOperation(replay)).ok).toBe(true);
  });

  test("refuses a mode the run cannot have had, and a record that is inconsistent about spend or replay", () => {
    for (const bad of [
      { ...mock, mode: "dry" },
      { ...mock, outcome: "paused" },
      { ...mock, mode: "live" },
      { ...mock, spend: { state: "authorized", control: "supported" } },
      { ...mock, mode: "replay" },
      { ...mock, mode: "replay", replayFrom: [] },
      { ...mock, replayFrom: ["/runs/orig"] },
      { ...mock, decision: "refused" },
      { ...mock, basis: `assessment:sha256:${"1".repeat(64)}` },
    ]) {
      expect(validateRecord(withOperation(bad)).ok).toBe(false);
    }
  });

  test("is attempt metadata: it takes no part in the source's digest", () => {
    expect(recordId(source())).toBe(recordId(withOperation(mock) as never));
  });
});
