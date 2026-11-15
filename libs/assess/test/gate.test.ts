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
import { readFileSync } from "node:fs";
import {
  AssessNotOfferedError,
  BasisNotFoundError,
  DispatchRefusedError,
  InvalidAssessmentRequestError,
  recordAssessment,
  requireRescorePermitted,
  rescore,
} from "../src/index";
import { counting, importOnly, importRun, lockedTransform, rescoreRequest } from "./support";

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

describe("the project's stored opt-in", () => {
  const hosted = { kind: "hosted", name: "judge-cloud" } as const;
  const request = (original: Parameters<typeof rescoreRequest>[0], label: string) =>
    rescoreRequest(original, { ...judge, label, spend: { authorized: true } });

  test("is off by default, and a request needs nothing but the store to be allowed once it is on", async () => {
    const { store, original } = await setup();
    const adapter = syntheticJudgeAdapter({ destination: hosted });
    expect(store.destinations()).toEqual([]);
    expect(checksOf(await refused(rescore(store, adapter, request(original, "first"))))).toEqual([
      "destination_opt_in",
    ]);

    store.enableDestination("judge-cloud", "owner agreed");
    const outcome = await rescore(store, adapter, request(original, "second"));
    expect(outcome.operation.destination).toEqual({ kind: "hosted", name: "judge-cloud", optedIn: true });
  });

  test("is per destination, and turning it off refuses again", async () => {
    const { store, original } = await setup();
    const adapter = syntheticJudgeAdapter({ destination: hosted });
    store.enableDestination("some-other-cloud");
    expect(checksOf(await refused(rescore(store, adapter, request(original, "first"))))).toEqual([
      "destination_opt_in",
    ]);

    store.enableDestination("judge-cloud");
    await rescore(store, adapter, request(original, "second"));
    store.disableDestination("judge-cloud");
    expect(checksOf(await refused(rescore(store, adapter, request(original, "third"))))).toEqual([
      "destination_opt_in",
    ]);
  });

  test("does not let a restricted project through, whatever it enabled", async () => {
    const { store, original } = await setup();
    store.enableDestination("judge-cloud");
    store.restrict("held-out material");
    const error = await refused(
      rescore(store, syntheticJudgeAdapter({ destination: hosted }), request(original, "x")),
    );
    expect(checksOf(error)).toEqual(["permission"]);
    expect(error.restricted).toBe(true);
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

describe("an adapter that offers no assess, and the protocol that is stated anyway", () => {
  const STATED = "held-out truth was opened once with one frozen rule";
  const REAL_REASON =
    "held-out truth was opened once with one frozen rule; a generic rescore would be a further look at it";
  const bytes = (path: string) => readFileSync(path);

  test("a locked evaluation is refused for its protocol, not for the adapter's lack of assess, and nothing is stored", async () => {
    const store = workspace.open();
    const locked = lockedEvaluation();
    store.importRecords(locked.records);
    const before = bytes(store.path);
    const counts = store.listAssessments().length;

    const error = await refused(
      rescore(store, importOnly(referenceAdapter), rescoreRequest(locked.candidate)),
    );

    expect(error).not.toBeInstanceOf(AssessNotOfferedError);
    expect(error.protocolRefused).toBe(true);
    expect(error.restricted).toBe(false);
    expect(checksOf(error)).toEqual(["permission"]);
    expect(error.message).toContain(REAL_REASON);
    expect(error.denial.protocol.map((s) => s.where)).toEqual([
      "the assessment's settings.protocol",
      "the run's configuration.protocol",
      "the run's locked_evaluation_protocol warning",
    ]);
    expect(bytes(store.path).equals(before)).toBe(true);
    expect(store.listAssessments()).toHaveLength(counts);
  });

  test("the same evidence is refused the same way by an adapter that does offer assess, and no scorer runs", async () => {
    const store = workspace.open();
    const locked = lockedEvaluation();
    store.importRecords(locked.records);
    const counted = counting(referenceAdapter);
    const withAssess = await refused(rescore(store, counted.adapter, rescoreRequest(locked.candidate)));
    const without = await refused(
      rescore(store, importOnly(referenceAdapter), rescoreRequest(locked.candidate)),
    );
    expect(counted.calls()).toBe(0);
    expect(without.message).toBe(withAssess.message);
    expect(without.denial).toEqual(withAssess.denial);
  });

  test("a run imported with a locked statement on its assessment alone is refused for it too", async () => {
    const { store, original } = await setup(lockedTransform);
    const error = await refused(rescore(store, importOnly(referenceAdapter), rescoreRequest(original)));
    expect(error.protocolRefused).toBe(true);
    expect(error.message).toContain(STATED);
  });

  test("a basis that states no protocol is still the adapter's lack of assess", async () => {
    const { store, original } = await setup();
    const before = bytes(store.path);
    await expect(
      rescore(store, importOnly(referenceAdapter), rescoreRequest(original)),
    ).rejects.toBeInstanceOf(AssessNotOfferedError);
    expect(bytes(store.path).equals(before)).toBe(true);
  });

  test("a protocol that permits a rescore leaves the adapter's lack of assess as the reason", async () => {
    const { store, original } = await setup((records) =>
      records.map((r) =>
        r.kind === "assessment" ? { ...r, settings: { protocol: { generic_rescore: "permitted" } } } : r,
      ),
    );
    await expect(
      rescore(store, importOnly(referenceAdapter), rescoreRequest(original)),
    ).rejects.toBeInstanceOf(AssessNotOfferedError);
  });

  test("a malformed request is reported as one by an adapter with no assess, before anything is read", async () => {
    const { store, original } = await setup();
    const locked = lockedEvaluation();
    store.importRecords(locked.records);
    const bad = [
      rescoreRequest(original, { label: " " }),
      rescoreRequest(locked.candidate, { label: " " }),
      rescoreRequest(undefined as never),
      rescoreRequest(original, { assessedAt: "yesterday" }),
    ];
    for (const request of bad) {
      await expect(rescore(store, importOnly(referenceAdapter), request)).rejects.toBeInstanceOf(
        InvalidAssessmentRequestError,
      );
    }
  });

  test("an assessment that is not stored is still not found, whatever the adapter offers", async () => {
    const { store } = await setup();
    const missing = rescoreRequest(`assessment:sha256:${"0".repeat(64)}` as never);
    await expect(rescore(store, importOnly(referenceAdapter), missing)).rejects.toBeInstanceOf(
      BasisNotFoundError,
    );
  });

  test("a restricted project is refused for the restriction before the evidence is read, and the protocol is not yet known", async () => {
    const store = workspace.open();
    const locked = lockedEvaluation();
    store.importRecords(locked.records);
    store.restrict("held for a privacy review");
    const error = await refused(
      rescore(store, importOnly(referenceAdapter), rescoreRequest(locked.candidate)),
    );
    expect(error.restricted).toBe(true);
    expect(error.protocolRefused).toBe(false);
    expect(error.refusals[0]?.reason).toContain("held for a privacy review");
  });

  test("requireRescorePermitted says the same without any adapter, and returns quietly when nothing forbids", async () => {
    const store = workspace.open();
    const locked = lockedEvaluation();
    store.importRecords(locked.records);
    try {
      requireRescorePermitted(store, { assessment: locked.candidate });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(DispatchRefusedError);
      expect((error as DispatchRefusedError).message).toContain(REAL_REASON);
    }
    expect(() =>
      requireRescorePermitted(store, { assessment: `assessment:sha256:${"0".repeat(64)}` as never }),
    ).toThrow(BasisNotFoundError);
  });

  test("recording an assessment of a locked evaluation is refused for the protocol too", async () => {
    const store = workspace.open();
    const locked = lockedEvaluation();
    store.importRecords(locked.records);
    const error = await refused(
      recordAssessment(store, referenceAdapter, { ...rescoreRequest(locked.candidate), records: [] }),
    );
    expect(error.protocolRefused).toBe(true);
    expect(error.operation).toBe("recordAssessment");
  });
});
