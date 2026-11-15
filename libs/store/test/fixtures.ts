// Synthetic evidence for the store tests: one imported "unit" the way an adapter would hand it over
// (source, run, artifacts, observations, evaluations, assessment). No real data.
import { createHash } from "node:crypto";
import type {
  AnyRecord,
  ArtifactRecord,
  AssessmentRecord,
  EvaluationRecord,
  ObservationRecord,
  RunRecord,
  SourceRecord,
} from "@assay/records";
import { identityKey, known, missing, recordId } from "@assay/records";

export const digestOf = (seed: string) =>
  `sha256:${createHash("sha256").update(seed).digest("hex")}` as const;

export const BILLED_PER_CALL = 0.01;

export interface UnitOptions {
  readonly runId?: string;
  /** Where the unit was read from; also prefixes artifact locators. */
  readonly locator?: string;
  /** Changes the content of one observation (and so of the unit as a whole). */
  readonly alter?: boolean;
  readonly scenarios?: readonly string[];
  /** Whether Assay holds the artifact bytes. Default `referenced`. */
  readonly custody?: "captured" | "referenced";
}

export interface Unit {
  readonly records: AnyRecord[];
  readonly source: SourceRecord;
  readonly run: RunRecord;
  readonly observations: ObservationRecord[];
  readonly artifacts: ArtifactRecord[];
  readonly evaluations: EvaluationRecord[];
  readonly assessment: AssessmentRecord;
}

const ARMS = ["baseline", "candidate"] as const;

export function unit(options: UnitOptions = {}): Unit {
  const runId = options.runId ?? "run-1";
  const locator = options.locator ?? `canonical/${runId}`;
  const scenarios = options.scenarios ?? ["s1", "s2"];

  const source: SourceRecord = {
    kind: "source",
    schemaVersion: 1,
    project: "demo",
    system: "demo-framework",
    sourceId: runId,
    contentDigest: digestOf(`${runId}:${options.alter === true ? "altered" : "original"}`),
    locator,
    attempt: {
      importedAt: "2026-01-06T10:00:00Z",
      adapter: { name: "demo-adapter", version: "1.0.0" },
    },
  };
  const sourceId = recordId(source);

  const run: RunRecord = {
    kind: "run",
    schemaVersion: 1,
    project: "demo",
    suite: "answers",
    key: { scheme: "native", runId },
    startedAt: known("2026-01-05T09:00:00Z"),
    completion: known("completed"),
    configuration: known({ temperature: 0 }),
    arms: ARMS.map((armId) => ({ armId, configuration: known({ arm: armId }) })),
    sourceState: { commit: known("6fddcb9"), dirty: known(false), changedPaths: known([]) },
    dataset: known({ id: "answers-v3" }),
    scenarioDigestCovers: known(["input"]),
    warnings: [],
    source: sourceId,
  };

  const artifacts: ArtifactRecord[] = [];
  const observations: ObservationRecord[] = [];
  const evaluations: EvaluationRecord[] = [];
  for (const armId of ARMS) {
    for (const scenarioId of scenarios) {
      const name = `${scenarioId}/${armId}/response.json`;
      const artifact: ArtifactRecord = {
        kind: "artifact",
        schemaVersion: 1,
        project: "demo",
        scope: runId,
        name,
        contentDigest: digestOf(`${runId}/${name}`),
        size: 100,
        custody: options.custody ?? "referenced",
        locator: `${locator}/${name}`,
        source: sourceId,
      };
      artifacts.push(artifact);
      const altered = options.alter === true && armId === "baseline" && scenarioId === scenarios[0];
      const observation: ObservationRecord = {
        kind: "observation",
        schemaVersion: 1,
        project: "demo",
        suite: "answers",
        key: { scheme: "native", runId, armId, scenarioId, repetition: 0 },
        scenarioDigest: known(digestOf(`scenario:${scenarioId}`)),
        outcome: altered ? "failed" : "completed",
        ...(altered ? { error: "timeout" } : {}),
        calls: [
          {
            sequence: 0,
            origin: "live",
            status: altered ? "failed" : "succeeded",
            cost: { basis: "billed", usd: BILLED_PER_CALL },
          },
        ],
        outputs: [{ role: "response", artifact: recordId(artifact) }],
        source: sourceId,
      };
      observations.push(observation);
      if (armId === "baseline") {
        evaluations.push({
          kind: "evaluation",
          schemaVersion: 1,
          project: "demo",
          suite: "answers",
          trial: identityKey(observation),
          observation: recordId(observation),
          sourceEvaluationId: `eval-${runId}-${scenarioId}`,
          evaluator: { id: "gates", revision: "3", kind: "deterministic", scorerCommit: known("6fddcb9") },
          expectations: known(digestOf("expectations")),
          results: [{ criterion: "cites-source", state: "passed" }],
          metrics: [],
          source: sourceId,
        });
      }
    }
  }

  const members = evaluations
    .map((evaluation) => ({
      trial: evaluation.trial,
      evaluation: recordId(evaluation),
      basis: "original" as const,
    }))
    .sort((a, b) => (a.trial < b.trial ? -1 : 1));
  const assessment: AssessmentRecord = {
    kind: "assessment",
    schemaVersion: 1,
    project: "demo",
    suite: "answers",
    run: { scheme: "native", runId },
    armId: "baseline",
    label: "original",
    evaluator: { id: "gates", revision: "3", kind: "deterministic", scorerCommit: known("6fddcb9") },
    expectationVersion: known("answers-v3"),
    settings: {},
    expectedTrials: known(members.length),
    members,
    metrics: [],
    source: sourceId,
  };

  return {
    records: [source, run, ...artifacts, ...observations, ...evaluations, assessment],
    source,
    run,
    observations,
    artifacts,
    evaluations,
    assessment,
  };
}

/** A legacy run: no run header, so provenance is explicitly missing and cases are keyed by name. */
export function legacyUnit(options: { locator?: string; alter?: boolean } = {}): AnyRecord[] {
  const why = "legacy run has no run header";
  const runId = "2025-12-01-extraction";
  const source: SourceRecord = {
    kind: "source",
    schemaVersion: 1,
    project: "demo",
    system: "demo-framework",
    sourceId: runId,
    contentDigest: digestOf(`${runId}:${options.alter === true ? "altered" : "original"}`),
    locator: options.locator ?? `canonical/${runId}`,
    attempt: { importedAt: "2026-01-06T10:00:00Z", adapter: { name: "demo-adapter", version: "1.0.0" } },
  };
  const run: RunRecord = {
    kind: "run",
    schemaVersion: 1,
    project: "demo",
    suite: "extraction",
    key: { scheme: "legacy", runId },
    startedAt: missing(why),
    completion: missing(why),
    configuration: missing(why),
    arms: [],
    sourceState: { commit: missing(why), dirty: missing(why), changedPaths: missing(why) },
    dataset: missing(why),
    scenarioDigestCovers: missing(why),
    warnings: [],
    source: recordId(source),
  };
  const observation: ObservationRecord = {
    kind: "observation",
    schemaVersion: 1,
    project: "demo",
    suite: "extraction",
    key: { scheme: "legacy", runId, caseKey: "invoice 4" },
    scenarioDigest: missing(why),
    outcome: options.alter === true ? "failed" : "completed",
    ...(options.alter === true ? { error: "bad parse" } : {}),
    calls: [],
    outputs: [],
    source: recordId(source),
  };
  return [source, run, observation];
}
