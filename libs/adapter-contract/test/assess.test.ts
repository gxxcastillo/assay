import { describe, expect, test } from "bun:test";
import { known, missing } from "@assay/records";
import type { AssessmentRecord, EvaluationRecord, ObservationRecord } from "@assay/records";
import { identityKey, recordId } from "@assay/records";
import {
  AssessRefusedError,
  CONTRACT_VERSION,
  InvalidAdapterError,
  adapterProblems,
  assessCoverageProblems,
  defineAdapter,
  isAssessRefused,
  parseAssessOutput,
} from "../src/index";
import type { Adapter, AssessDeclaration, AssessRequest } from "../src/index";

const adapter = (assess: AssessDeclaration | undefined, method = assess !== undefined): Adapter => ({
  name: "demo-adapter",
  version: "1.0.0",
  contractVersion: CONTRACT_VERSION,
  system: "demo-framework",
  sourceVersions: ["1"],
  capabilities: {
    operations: { import: { canSpend: false }, ...(assess === undefined ? {} : { assess }) },
    origins: ["live"],
    capture: "incremental",
    scenarioDigestCovers: missing("not said"),
  },
  metrics: [],
  import: async () => ({ sourceVersion: "1", records: [] }),
  ...(method ? { assess: async () => ({ records: [] }) } : {}),
});

describe("declaring assess", () => {
  test("an import-only adapter, as every adapter written so far is, is accepted unchanged", () => {
    const declared = adapter(undefined);
    expect(defineAdapter(declared)).toBe(declared);
  });

  test("a local deterministic assess needs only canSpend", () => {
    expect(adapterProblems(adapter({ canSpend: false }))).toEqual([]);
  });

  test("is present if and only if it is declared, in both directions", () => {
    expect(adapterProblems(adapter({ canSpend: false }, false)).join("\n")).toContain(
      "assess must be a function",
    );
    expect(adapterProblems(adapter(undefined, true)).join("\n")).toContain("not declared");
    expect(() => defineAdapter(adapter(undefined, true))).toThrow(InvalidAdapterError);
  });

  test("an assess that can spend must say whether it honors the project's spend control", () => {
    expect(adapterProblems(adapter({ canSpend: true })).join("\n")).toContain("spendControl");
    expect(adapterProblems(adapter({ canSpend: true, spendControl: "supported" }))).toEqual([]);
    expect(adapterProblems(adapter({ canSpend: true, spendControl: "unsupported" }))).toEqual([]);
    expect(
      adapterProblems(adapter({ canSpend: false, spendControl: "maybe" as never })).join("\n"),
    ).toContain("spendControl");
  });

  test("a hosted destination names itself, and a destination is local or hosted", () => {
    expect(
      adapterProblems(adapter({ canSpend: false, destination: { kind: "hosted", name: "cloud" } })),
    ).toEqual([]);
    expect(
      adapterProblems(adapter({ canSpend: false, destination: { kind: "hosted", name: " " } })).join("\n"),
    ).toContain("must name");
    expect(
      adapterProblems(adapter({ canSpend: false, destination: { kind: "elsewhere" as never } })).join("\n"),
    ).toContain("local");
  });
});

describe("an adapter's refusal", () => {
  test("is recognised by class and by name", () => {
    const refusal = new AssessRefusedError("the protocol forbids it");
    expect(isAssessRefused(refusal)).toBe(true);
    expect(isAssessRefused(Object.assign(new Error("x"), { name: "AssessRefusedError" }))).toBe(true);
    expect(isAssessRefused(new Error("x"))).toBe(false);
    expect(refusal.message).toContain("the protocol forbids it");
  });
});

// A minimal population: one run, one trial, one original evaluation, and a request that hands them over.
const problemsOf = (parsed: ReturnType<typeof parseAssessOutput>): string[] =>
  parsed.ok ? [] : [...parsed.problems];
const digest = (c: string) => `sha256:${c.repeat(64)}` as const;
const observation: ObservationRecord = {
  kind: "observation",
  schemaVersion: 1,
  project: "demo",
  suite: "s",
  key: { scheme: "native", runId: "r", armId: "A", scenarioId: "sc", repetition: 0 },
  scenarioDigest: known(digest("a")),
  outcome: "completed",
  calls: [],
  outputs: [],
};
const evaluator = (commit = "c0ffee1") => ({
  id: "gates",
  revision: "3",
  kind: "deterministic" as const,
  scorerCommit: known(commit),
});
const original: EvaluationRecord = {
  kind: "evaluation",
  schemaVersion: 1,
  project: "demo",
  suite: "s",
  trial: identityKey(observation),
  observation: recordId(observation),
  sourceEvaluationId: "e1",
  evaluator: evaluator(),
  expectations: known(digest("b")),
  results: [{ criterion: "g", state: "failed" }],
  metrics: [],
};
const basis: AssessmentRecord = {
  kind: "assessment",
  schemaVersion: 1,
  project: "demo",
  suite: "s",
  run: { scheme: "native", runId: "r" },
  armId: "A",
  label: "original",
  evaluator: evaluator(),
  expectationVersion: known("v1"),
  settings: {},
  expectedTrials: known(1),
  members: [{ trial: original.trial, evaluation: recordId(original), basis: "original" }],
  metrics: [],
};
const request: AssessRequest = {
  project: "demo",
  assessedAt: "2031-01-01T00:00:00Z",
  label: "corrected",
  evaluator: { id: "gates" },
  settings: {},
  run: { id: `run:${digest("c")}`, record: {} as never },
  basis: { id: recordId(basis), record: basis },
  trials: [
    {
      identity: identityKey(observation),
      id: recordId(observation),
      observation,
      outputs: [],
      judged: { id: recordId(original), evaluation: original, basis: "original" },
    },
  ],
};

function good() {
  const corrected = { ...evaluator("5c0de42"), revision: "4" };
  const evaluation: EvaluationRecord = {
    ...original,
    sourceEvaluationId: "e2",
    evaluator: corrected,
    results: [{ criterion: "g", state: "passed" }],
  };
  const assessment: AssessmentRecord = {
    ...basis,
    label: "corrected",
    evaluator: corrected,
    settings: { scorer: { commit: "5c0de42", dirty: true, changedPaths: ["src/score.ts"] } },
    members: [{ trial: evaluation.trial, evaluation: recordId(evaluation), basis: "original" }],
  };
  return { evaluation, assessment };
}

describe("checking what assess returned", () => {
  const local: AssessDeclaration = { canSpend: false };

  test("accepts a new assessment of the population with its own evaluator, dirty state included", () => {
    const { evaluation, assessment } = good();
    const parsed = parseAssessOutput(request, local, { records: [evaluation, assessment] });
    expect(parsed).toMatchObject({ ok: true });
  });

  test("reports every problem together", () => {
    const { evaluation, assessment } = good();
    const bad = parseAssessOutput(request, local, {
      records: [
        {
          ...evaluation,
          evaluator: evaluator(),
          sourceEvaluationId: "e1",
          observation: `observation:${digest("9")}` as never,
        },
        {
          ...assessment,
          label: "original",
          settings: {},
          evaluator: { ...evaluator(), scorerCommit: missing("none") },
        },
      ],
      usage: { calls: 1, cost: { basis: "not_billed" } },
    });
    expect(bad.ok).toBe(false);
    const text = problemsOf(bad).join("\n");
    expect(text).toContain("requested");
    expect(text).toContain("identity of the one rescored");
    expect(text).toContain("scorerCommit must be known");
    expect(text).toContain("settings.scorer");
    expect(text).toContain("identity of an original evaluation");
    expect(text).toContain("was not handed over");
    expect(text).toContain("cannot spend but reported usage");
  });

  test("refuses an ai evaluator from an adapter that cannot spend, and a spending adapter that reports no usage", () => {
    const { evaluation, assessment } = good();
    const ai = { ...assessment.evaluator, kind: "ai" as const, model: "m", prompt: "p" };
    const asAi = parseAssessOutput(request, local, {
      records: [
        { ...evaluation, evaluator: ai },
        { ...assessment, evaluator: ai },
      ],
    });
    expect(problemsOf(asAi).join("\n")).toContain("does not declare that assess can spend");

    const spending: AssessDeclaration = { canSpend: true, spendControl: "supported" };
    const none = parseAssessOutput(request, spending, { records: [evaluation, assessment] });
    expect(problemsOf(none).join("\n")).toContain("must report its usage");
    expect(
      parseAssessOutput(request, spending, {
        records: [evaluation, assessment],
        usage: { calls: 0, cost: { basis: "not_billed" } },
      }).ok,
    ).toBe(true);
  });

  test("refuses a usage the attempt record could not hold: negative, not a number, or without a cost", () => {
    const { evaluation, assessment } = good();
    const spending: AssessDeclaration = { canSpend: true, spendControl: "supported" };
    const check = (usage: unknown) =>
      problemsOf(parseAssessOutput(request, spending, { records: [evaluation, assessment], usage } as never));
    expect(check({ calls: -1, cost: { basis: "not_billed" } }).join("\n")).toContain("usage calls");
    expect(check({ calls: Number.NaN, cost: { basis: "not_billed" } }).join("\n")).toContain("usage calls");
    expect(check({ calls: 1, inputTokens: -5, cost: { basis: "not_billed" } }).join("\n")).toContain(
      "usage inputTokens",
    );
    expect(check({ calls: 1 }).join("\n")).toContain("usage cost");
    expect(check({ calls: 1, cost: { basis: "billed", usd: -0.5 } }).join("\n")).toContain(
      "cost must not be negative",
    );
    expect(check({ calls: 1, cost: { basis: "billed", usd: Number.NaN } }).join("\n")).toContain(
      "finite number",
    );
    expect(check({ calls: 1, cost: { basis: "free" } }).join("\n")).toContain("usage cost");
    expect(check("a lot")).not.toEqual([]);
    // Reported even when the adapter should not have reported one at all, alongside that problem.
    const text = problemsOf(
      parseAssessOutput(request, local, {
        records: [evaluation, assessment],
        usage: { calls: -1, cost: { basis: "not_billed" } },
      }),
    ).join("\n");
    expect(text).toContain("usage calls");
    expect(text).toContain("cannot spend but reported usage");
  });

  test("refuses anything but an assessment and its evaluations, a second assessment, and an orphan evaluation", () => {
    const { evaluation, assessment } = good();
    const twice = parseAssessOutput(request, local, { records: [evaluation, assessment, assessment] });
    expect(twice.ok).toBe(false);
    const orphan = parseAssessOutput(request, local, {
      records: [evaluation, { ...evaluation, sourceEvaluationId: "e3" }, assessment],
    });
    expect(problemsOf(orphan).join("\n")).toContain("does not hold");
    const none = parseAssessOutput(request, local, { records: [evaluation] });
    expect(problemsOf(none)).toEqual(["expected exactly one assessment, found 0"]);
  });
});

describe("the assessment covers the population it was handed", () => {
  const local: AssessDeclaration = { canSpend: false };
  // A second trial, handed over with no original judgment (it was not scored by the original scorer).
  const second: ObservationRecord = {
    ...observation,
    key: { scheme: "native", runId: "r", armId: "A", scenarioId: "sc-2", repetition: 0 },
  };
  const wide: AssessRequest = {
    ...request,
    trials: [
      ...request.trials,
      { identity: identityKey(second), id: recordId(second), observation: second, outputs: [] },
    ],
  };
  const withSettings = (settings: unknown) => {
    const { evaluation, assessment } = good();
    return { records: [evaluation, { ...assessment, settings }] as never };
  };
  const scorer = { commit: "5c0de42", dirty: false };

  test("a trial that was handed and is neither scored nor listed is a problem, and a listed one with a reason is not", () => {
    const missingOne = parseAssessOutput(wide, local, withSettings({ scorer }));
    expect(problemsOf(missingOne).join("\n")).toContain(
      `1 handed trial(s) are neither scored nor listed in settings.unassessed with a reason: ${identityKey(second)}`,
    );

    const listed = parseAssessOutput(
      wide,
      local,
      withSettings({
        scorer,
        unassessed: [{ trial: identityKey(second), reason: "the trial did not complete" }],
      }),
    );
    expect(listed.ok).toBe(true);
    expect(assessCoverageProblems(wide, good().assessment)).toHaveLength(1);
  });

  test("an assessment with no member is refused, even when every trial is listed", () => {
    const { assessment } = good();
    const empty = parseAssessOutput(wide, local, {
      records: [
        {
          ...assessment,
          members: [],
          settings: {
            scorer,
            unassessed: wide.trials.map((t) => ({ trial: t.identity, reason: "not scored" })),
          },
        },
      ],
    });
    expect(problemsOf(empty).join("\n")).toContain("holds no member");
  });

  test("a list that names an unknown trial, repeats one, omits a reason, or lists a member is refused", () => {
    const first = identityKey(observation);
    const other = identityKey(second);
    const check = (unassessed: unknown) =>
      problemsOf(parseAssessOutput(wide, local, withSettings({ scorer, unassessed }))).join("\n");

    expect(
      check([
        { trial: other, reason: "r" },
        { trial: "observation:{}", reason: "r" },
      ]),
    ).toContain("names trial observation:{}, which was not handed over");
    expect(
      check([
        { trial: other, reason: "r" },
        { trial: other, reason: "r" },
      ]),
    ).toContain(`trial ${other} is listed twice`);
    expect(check([{ trial: other, reason: "  " }])).toContain("settings.unassessed[0] must be");
    expect(check([{ trial: other }])).toContain("settings.unassessed[0] must be");
    expect(check(["x"])).toContain("settings.unassessed[0] must be");
    expect(check({ trial: other, reason: "r" })).toContain("must be a list");
    expect(
      check([
        { trial: first, reason: "r" },
        { trial: other, reason: "r" },
      ]),
    ).toContain(`trial ${first} is both a member and listed`);
  });
});
