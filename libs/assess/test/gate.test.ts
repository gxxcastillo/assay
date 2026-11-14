import { describe, expect, test } from "bun:test";
import type { RefusalCheck } from "@assay/adapter-contract";
import type { AssessmentRecord, EvaluationRecord, SourceRecord } from "@assay/records";
import {
  SYNTHETIC_MODEL,
  SYNTHETIC_PROMPT,
  SYNTHETIC_RATE_USD,
  lockedEvaluation,
  referenceAdapter,
  syntheticJudgeAdapter,
} from "@assay/testing";
import { useWorkspace } from "@assay/testing/workspace";
import { DispatchRefusedError, rescore } from "../src/index";
import { counting, importRun, lockedTransform, rescoreRequest } from "./support";

// The shared dispatch gate in front of every reassessment: permission always, destination opt-in only
// for hosted transmission, spend authorization and a supported spend control only for an operation that
// can spend. Each refusal states its reason, all together, and nothing is scored or stored.

const workspace = useWorkspace("demo");
const judge = { evaluator: { id: "synthetic-judge" } };

async function setup(transform?: Parameters<typeof importRun>[3]) {
  const store = workspace.open();
  const imported = await importRun(store, workspace.directory(), {}, transform);
  return { store, ...imported };
}

const checksOf = (error: unknown): RefusalCheck[] =>
  (error as DispatchRefusedError).refusals.map((r) => r.check);

async function refused(promise: Promise<unknown>): Promise<DispatchRefusedError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DispatchRefusedError);
  return error as DispatchRefusedError;
}

describe("a local deterministic reassessment", () => {
  test("passes with permission alone, whatever spend authorization or opt-ins are or are not given", async () => {
    const { store, original } = await setup();
    const outcome = await rescore(store, referenceAdapter, rescoreRequest(original));
    expect(outcome.operation).toMatchObject({
      decision: "allowed",
      destination: { kind: "local" },
      spend: { state: "not_required" },
    });

    const second = await rescore(
      store,
      referenceAdapter,
      rescoreRequest(original, { label: "again", spend: { authorized: false }, optedInDestinations: [] }),
    );
    expect(second.assessment).not.toBe(outcome.assessment);
  });
});

describe("a paid reassessment", () => {
  test("is refused without explicit authorization, before the scorer runs and with nothing stored", async () => {
    const { store, original } = await setup();
    const counted = counting(syntheticJudgeAdapter());
    const counts = JSON.stringify(store.counts());

    const error = await refused(rescore(store, counted.adapter, rescoreRequest(original, { ...judge })));

    expect(checksOf(error)).toEqual(["spend_authorization"]);
    expect(error.message).toContain("can spend money and was not explicitly authorized");
    expect(counted.calls()).toBe(0);
    expect(JSON.stringify(store.counts())).toBe(counts);

    // Saying "not authorized" is the same as saying nothing.
    const explicit = await refused(
      rescore(store, counted.adapter, rescoreRequest(original, { ...judge, spend: { authorized: false } })),
    );
    expect(checksOf(explicit)).toEqual(["spend_authorization"]);
  });

  test("is refused without a spend control the adapter supports, even when authorized", async () => {
    const { store, original } = await setup();
    const uncapped = counting(syntheticJudgeAdapter({ spendControl: "unsupported" }));
    const error = await refused(
      rescore(store, uncapped.adapter, rescoreRequest(original, { ...judge, spend: { authorized: true } })),
    );
    expect(checksOf(error)).toEqual(["spend_control"]);
    expect(error.message).toContain("spend control is not supported by the adapter");
    expect(uncapped.calls()).toBe(0);
  });

  test("with authorization and a supported control records its model, prompt, and usage", async () => {
    const { store, original } = await setup();
    const counted = counting(syntheticJudgeAdapter());

    const outcome = await rescore(
      store,
      counted.adapter,
      rescoreRequest(original, { ...judge, label: "judged", spend: { authorized: true, capUsd: 1 } }),
    );

    expect(counted.calls()).toBe(1);
    const assessment = store.getVersion(outcome.assessment)?.record as AssessmentRecord;
    expect(assessment.evaluator).toMatchObject({
      kind: "ai",
      model: SYNTHETIC_MODEL,
      prompt: SYNTHETIC_PROMPT,
      scorerCommit: { state: "known", value: "1dd9e00" },
    });
    const evaluation = store.getVersion(assessment.members[0]?.evaluation as never)
      ?.record as EvaluationRecord;
    expect(evaluation.evaluator).toEqual(assessment.evaluator);

    const attempt = store.getVersion(outcome.attempt)?.record as SourceRecord;
    expect(attempt.attempt.operation).toMatchObject({
      name: "assess",
      decision: "allowed",
      destination: { kind: "local" },
      spend: { state: "authorized", control: "supported", capUsd: 1 },
    });
    expect(attempt.attempt.operation?.usage).toMatchObject({
      calls: 6,
      outputTokens: 48,
      cost: { basis: "billed" },
    });
    const usage = attempt.attempt.operation?.usage;
    expect(usage?.inputTokens).toBeGreaterThan(0);
    const cost = usage?.cost;
    expect(cost?.basis === "billed" ? cost.usd : Number.NaN).toBeCloseTo(6 * SYNTHETIC_RATE_USD, 10);
    // A model-based assessment is stored beside the original like any other.
    expect(store.counts().assessment.identities).toBe(2);
  });

  test("a cap the judge would exceed is the adapter's own refusal: nothing is stored", async () => {
    const { store, original } = await setup();
    const counts = JSON.stringify(store.counts());
    await expect(
      rescore(
        store,
        syntheticJudgeAdapter(),
        rescoreRequest(original, { ...judge, spend: { authorized: true, capUsd: 0.001 } }),
      ),
    ).rejects.toThrow(/over the cap/);
    expect(JSON.stringify(store.counts())).toBe(counts);
  });

  test("an adapter that declares it can spend must report usage, and one that cannot must not", async () => {
    const { store, original } = await setup();
    const judgeAdapter = syntheticJudgeAdapter();
    const scored = judgeAdapter.assess as NonNullable<typeof judgeAdapter.assess>;
    const silent = {
      ...judgeAdapter,
      assess: async (request: Parameters<typeof scored>[0]) => {
        const { usage: _usage, ...rest } = await scored(request);
        return rest;
      },
    };
    await expect(
      rescore(store, silent, rescoreRequest(original, { ...judge, spend: { authorized: true } })),
    ).rejects.toThrow(/must report its usage/);
  });
});

describe("a hosted reassessment", () => {
  const hosted = { kind: "hosted", name: "judge-cloud" } as const;

  test("is refused without the project's opt-in for that destination", async () => {
    const { store, original } = await setup();
    const counted = counting(syntheticJudgeAdapter({ destination: hosted }));
    const error = await refused(
      rescore(store, counted.adapter, rescoreRequest(original, { ...judge, spend: { authorized: true } })),
    );
    expect(checksOf(error)).toEqual(["destination_opt_in"]);
    expect(error.message).toContain('hosted destination "judge-cloud"');
    expect(counted.calls()).toBe(0);

    // An opt-in for some other destination is not an opt-in for this one.
    const other = await refused(
      rescore(
        store,
        counted.adapter,
        rescoreRequest(original, {
          ...judge,
          spend: { authorized: true },
          optedInDestinations: ["elsewhere"],
        }),
      ),
    );
    expect(checksOf(other)).toEqual(["destination_opt_in"]);
  });

  test("passes with the opt-in and records where the evidence went", async () => {
    const { store, original } = await setup();
    const outcome = await rescore(
      store,
      syntheticJudgeAdapter({ destination: hosted }),
      rescoreRequest(original, {
        ...judge,
        spend: { authorized: true },
        optedInDestinations: ["judge-cloud"],
      }),
    );
    expect(outcome.operation.destination).toEqual({ kind: "hosted", name: "judge-cloud", optedIn: true });
  });
});

describe("the protocol, read from the evidence", () => {
  test("a locked evaluation's own statement refuses the rescore, with its reason, before any file is read", async () => {
    const { store, original } = await setup(lockedTransform);
    const counted = counting(referenceAdapter);
    const error = await refused(rescore(store, counted.adapter, rescoreRequest(original)));
    expect(checksOf(error)).toEqual(["permission"]);
    expect(error.protocolRefused).toBe(true);
    expect(error.restricted).toBe(false);
    expect(error.message).toContain("held-out truth was opened once with one frozen rule");
    expect(error.denial.protocol.map((s) => s.where)).toEqual([
      "the assessment's settings.protocol",
      "the run's locked_evaluation_protocol warning",
    ]);
    expect(counted.calls()).toBe(0);
  });

  test("the locked-evaluation fixture is refused from settings.protocol alone, though it holds no saved outputs", async () => {
    const store = workspace.open();
    const locked = lockedEvaluation();
    store.importRecords(locked.records);
    const error = await refused(rescore(store, referenceAdapter, rescoreRequest(locked.candidate)));
    expect(error.protocolRefused).toBe(true);
    expect(error.message).toContain(
      "held-out truth was opened once with one frozen rule; a generic rescore would be a further look at it",
    );
  });

  test("a protocol that permits a generic rescore does not refuse it", async () => {
    const { store, original } = await setup((records) =>
      records.map((r) =>
        r.kind === "assessment" ? { ...r, settings: { protocol: { generic_rescore: "permitted" } } } : r,
      ),
    );
    const outcome = await rescore(store, referenceAdapter, rescoreRequest(original));
    expect(outcome.evaluations).toBe(6);
  });

  test("a statement Assay does not recognise is treated as a refusal", async () => {
    const { store, original } = await setup((records) =>
      records.map((r) =>
        r.kind === "assessment" ? { ...r, settings: { protocol: { generic_rescore: "maybe" } } } : r,
      ),
    );
    const error = await refused(rescore(store, referenceAdapter, rescoreRequest(original)));
    expect(error.message).toContain("does not recognise");
  });

  // A protocol that is stated in any shape other than an object that says "permitted" refuses: the
  // statement that matters most must not be lost because it is spelled as a string or has no verdict.
  const unreadable: readonly [string, unknown, string][] = [
    ['the text "locked"', "locked", 'the text "locked"'],
    ["an object with no verdict", { locked: true }, "without generic_rescore"],
    ["an empty object", {}, "without generic_rescore"],
    ["null", null, "is null"],
    ["a number", 3, "number 3"],
    ["a list", ["refused"], "a list of 1"],
    ["a verdict that is not text", { generic_rescore: true }, "does not recognise"],
  ];

  test.each(unreadable)(
    "an assessment's settings.protocol stated as %s refuses, saying where and what was found",
    async (_name, protocol, found) => {
      const { store, original } = await setup((records) =>
        records.map((r) => (r.kind === "assessment" ? { ...r, settings: { protocol } } : r)),
      );
      const counted = counting(referenceAdapter);
      const error = await refused(rescore(store, counted.adapter, rescoreRequest(original)));
      expect(error.protocolRefused).toBe(true);
      expect(error.denial.protocol.map((s) => s.where)).toEqual(["the assessment's settings.protocol"]);
      expect(error.message).toContain(found);
      expect(counted.calls()).toBe(0);
    },
  );

  test.each(unreadable)(
    "a run's configuration.protocol stated as %s refuses, saying where and what was found",
    async (_name, protocol, found) => {
      const { store, original } = await setup((records) =>
        records.map((r) =>
          r.kind === "run" ? { ...r, configuration: { state: "known", value: { protocol } } } : r,
        ),
      );
      const error = await refused(rescore(store, referenceAdapter, rescoreRequest(original)));
      expect(error.denial.protocol.map((s) => s.where)).toEqual(["the run's configuration.protocol"]);
      expect(error.message).toContain(found);
    },
  );

  test("a long value is not echoed in full", async () => {
    const long = "x".repeat(500);
    const { store, original } = await setup((records) =>
      records.map((r) => (r.kind === "assessment" ? { ...r, settings: { protocol: long } } : r)),
    );
    const error = await refused(rescore(store, referenceAdapter, rescoreRequest(original)));
    expect(error.message).toContain("...");
    expect(error.message.length).toBeLessThan(400);
  });

  test("a protocol that is not stated at all says nothing, and a permitted one in the run's configuration passes", async () => {
    const { store, original } = await setup((records) =>
      records.map((r) =>
        r.kind === "run"
          ? { ...r, configuration: { state: "known", value: { protocol: { generic_rescore: "permitted" } } } }
          : r,
      ),
    );
    expect((await rescore(store, referenceAdapter, rescoreRequest(original))).evaluations).toBe(6);
  });
});

describe("a restricted project", () => {
  test("refuses with the restriction's reason, and reports every other reason with it", async () => {
    const { store, original } = await setup();
    store.restrict("held for a privacy review");
    const counted = counting(
      syntheticJudgeAdapter({
        spendControl: "unsupported",
        destination: { kind: "hosted", name: "judge-cloud" },
      }),
    );

    const error = await refused(rescore(store, counted.adapter, rescoreRequest(original, { ...judge })));

    expect(error.restricted).toBe(true);
    expect(checksOf(error)).toEqual([
      "permission",
      "destination_opt_in",
      "spend_authorization",
      "spend_control",
    ]);
    expect(error.refusals[0]?.reason).toContain("held for a privacy review");
    expect(counted.calls()).toBe(0);

    store.lift();
    const outcome = await rescore(store, referenceAdapter, rescoreRequest(original));
    expect(outcome.evaluations).toBe(6);
  });

  test("a restricted project refuses the plain local rescore with the reason alone", async () => {
    const { store, original } = await setup();
    store.restrict("held for a privacy review");
    const error = await refused(rescore(store, referenceAdapter, rescoreRequest(original)));
    expect(checksOf(error)).toEqual(["permission"]);
    expect(error.denial.restriction?.reason).toBe("held for a privacy review");
  });
});

describe("all the reasons that apply are reported together", () => {
  test("a locked, hosted, uncapped, unauthorized dispatch is refused for all four", async () => {
    const { store, original } = await setup(lockedTransform);
    const adapter = syntheticJudgeAdapter({
      spendControl: "unsupported",
      destination: { kind: "hosted", name: "judge-cloud" },
    });
    const error = await refused(rescore(store, adapter, rescoreRequest(original, { ...judge })));
    expect(checksOf(error)).toEqual([
      "permission",
      "destination_opt_in",
      "spend_authorization",
      "spend_control",
    ]);
    expect(error.protocolRefused).toBe(true);
    expect(error.message.split("; ").length).toBeGreaterThanOrEqual(4);
  });
});
