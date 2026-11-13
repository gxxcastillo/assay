import { describe, expect, test } from "bun:test";
import {
  isIndependentRepetition,
  known,
  observationOrigin,
  recordId,
  summarizeMembership,
} from "../src/index";
import type { Call, ObservationRecord } from "../src/index";
import { assessment, evaluation, observation } from "./fixtures";

const call = (sequence: number, origin: "live" | "mock" | "replay"): Call => ({
  sequence,
  origin,
  status: "succeeded",
  cost: origin === "live" ? { basis: "billed", usd: 0.01 } : { basis: "not_billed" },
});

describe("observation origin", () => {
  test("comes from the calls", () => {
    expect(observationOrigin(observation({ calls: [call(0, "live"), call(1, "live")] }))).toBe("live");
    expect(observationOrigin(observation({ calls: [call(0, "mock")] }))).toBe("mock");
    expect(observationOrigin(observation({ calls: [call(0, "live"), call(1, "mock")] }))).toBe("mixed");
    expect(observationOrigin(observation({ calls: [] }))).toBe("none");
  });

  test("a replayed observation is not an independent repetition and says so", () => {
    const original = observation();
    const replayed: ObservationRecord = observation({
      calls: [call(0, "replay")],
      derivedFrom: recordId(original),
    });
    expect(observationOrigin(replayed)).toBe("replay");
    expect(isIndependentRepetition(replayed)).toBe(false);
    expect(isIndependentRepetition(original)).toBe(true);
  });
});

describe("reviewed populations", () => {
  test("report how many members were amended and how many carried forward", () => {
    const originals = ["s1", "s2", "s3", "s4"].map((scenarioId) =>
      evaluation(
        observation({ key: { scheme: "native", runId: "r", armId: "a", scenarioId, repetition: 0 } }),
      ),
    );
    const [first, ...rest] = originals;
    if (first === undefined) throw new Error("fixture needs at least one evaluation");
    const amendment = evaluation(
      observation({ key: { scheme: "native", runId: "r", armId: "a", scenarioId: "s1", repetition: 0 } }),
      {
        sourceEvaluationId: "amended",
        supersedes: recordId(first),
      },
    );

    const original = assessment(
      originals.map((e) => ({ trial: e.trial, evaluation: recordId(e), basis: "original" as const })),
    );
    const reviewed = assessment(
      [
        { trial: first.trial, evaluation: recordId(amendment), basis: "amended" as const },
        ...rest.map((e) => ({ trial: e.trial, evaluation: recordId(e), basis: "carried_forward" as const })),
      ],
      { label: "reviewed-1", supersedes: recordId(original), expectedTrials: known(5) },
    );

    expect(summarizeMembership(original)).toEqual({
      total: 4,
      original: 4,
      amended: 0,
      carriedForward: 0,
      unassessed: 0,
    });
    expect(summarizeMembership(reviewed)).toEqual({
      total: 4,
      original: 0,
      amended: 1,
      carriedForward: 3,
      unassessed: 1,
    });
  });
});
