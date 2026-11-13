// Synthetic records shaped like imported evaluation evidence. No real data.
import type {
  ArtifactRecord,
  AssessmentRecord,
  EvaluationRecord,
  ObservationRecord,
  RunRecord,
  SourceRecord,
} from "../src/index";
import { identityKey, known, missing, recordId } from "../src/index";

export const digestOf = (hex: string) => `sha256:${hex.repeat(64).slice(0, 64)}` as const;

export function source(overrides: Partial<SourceRecord> = {}): SourceRecord {
  return {
    kind: "source",
    schemaVersion: 1,
    project: "demo",
    system: "demo-framework",
    sourceId: "run-2026-01-05",
    contentDigest: digestOf("a"),
    locator: "runs/run-2026-01-05",
    attempt: { importedAt: "2026-01-06T10:00:00Z", adapter: { name: "demo-adapter", version: "1.0.0" } },
    ...overrides,
  };
}

export function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    kind: "run",
    schemaVersion: 1,
    project: "demo",
    suite: "answers",
    key: { scheme: "native", runId: "run-2026-01-05" },
    question: "Does the shorter prompt keep quality?",
    startedAt: known("2026-01-05T09:00:00Z"),
    completion: known("completed"),
    configuration: known({ temperature: 0 }),
    arms: [
      { armId: "baseline", configuration: known({ prompt: "long" }) },
      { armId: "candidate", label: "short prompt", configuration: known({ prompt: "short" }) },
    ],
    sourceState: {
      commit: known("6fddcb9"),
      dirty: known(true),
      changedPaths: known(["src/prompt.ts"]),
    },
    dataset: known({ id: "answers-v3", digest: digestOf("d") }),
    scenarioDigestCovers: known(["input"]),
    warnings: [
      { code: "dirty_tree", message: "Working tree had uncommitted changes", details: { paths: 1 } },
    ],
    ...overrides,
  };
}

/** A run recognized as legacy: it has no header, so every provenance field says so. */
export function legacyRun(): RunRecord {
  const why = "legacy run has no run header";
  return {
    kind: "run",
    schemaVersion: 1,
    project: "demo",
    suite: "extraction",
    key: { scheme: "legacy", runId: "2025-12-01-extraction" },
    startedAt: missing(why),
    completion: missing(why),
    configuration: missing(why),
    arms: [],
    sourceState: { commit: missing(why), dirty: missing(why), changedPaths: missing(why) },
    dataset: missing(why),
    scenarioDigestCovers: missing(why),
    warnings: [],
  };
}

export function observation(overrides: Partial<ObservationRecord> = {}): ObservationRecord {
  return {
    kind: "observation",
    schemaVersion: 1,
    project: "demo",
    suite: "answers",
    key: { scheme: "native", runId: "run-2026-01-05", armId: "baseline", scenarioId: "s1", repetition: 0 },
    scenarioDigest: known(digestOf("5")),
    outcome: "completed",
    calls: [
      {
        sequence: 0,
        origin: "live",
        status: "succeeded",
        cost: { basis: "billed", usd: 0.0123 },
        model: "demo-model",
        usage: { inputTokens: 100, outputTokens: 40 },
      },
    ],
    outputs: [],
    ...overrides,
  };
}

export function artifact(overrides: Partial<ArtifactRecord> = {}): ArtifactRecord {
  return {
    kind: "artifact",
    schemaVersion: 1,
    project: "demo",
    scope: "run-2026-01-05",
    name: "s1/baseline/response.json",
    contentDigest: digestOf("c"),
    size: 2048,
    mediaType: "application/json",
    custody: "referenced",
    locator: "runs/run-2026-01-05/s1/baseline/response.json",
    ...overrides,
  };
}

export function evaluation(
  obs: ObservationRecord,
  overrides: Partial<EvaluationRecord> = {},
): EvaluationRecord {
  return {
    kind: "evaluation",
    schemaVersion: 1,
    project: obs.project,
    suite: obs.suite,
    trial: identityKey(obs),
    observation: recordId(obs),
    sourceEvaluationId: `eval-${JSON.stringify(obs.key)}`,
    evaluator: {
      id: "answer-gates",
      revision: "3",
      kind: "deterministic",
      scorerCommit: known("6fddcb9"),
    },
    expectations: known(digestOf("e")),
    results: [
      { criterion: "cites-source", state: "passed" },
      { criterion: "tone", state: "not_evaluated", detail: "pending review" },
    ],
    metrics: [
      {
        name: "gatesPassed",
        unit: known("count"),
        direction: "higher_is_better",
        aggregation: "count",
        value: { state: "computed", value: 1 },
      },
    ],
    ...overrides,
  };
}

export function assessment(
  members: AssessmentRecord["members"],
  overrides: Partial<AssessmentRecord> = {},
): AssessmentRecord {
  return {
    kind: "assessment",
    schemaVersion: 1,
    project: "demo",
    suite: "answers",
    run: { scheme: "native", runId: "run-2026-01-05" },
    armId: "baseline",
    label: "original",
    evaluator: {
      id: "answer-gates",
      revision: "3",
      kind: "deterministic",
      scorerCommit: known("6fddcb9"),
    },
    expectationVersion: known("answers-v3"),
    settings: {},
    expectedTrials: known(members.length),
    members,
    metrics: [],
    ...overrides,
  };
}
