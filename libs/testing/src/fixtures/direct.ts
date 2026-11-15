import { createHash } from "node:crypto";
import { identityKey, known, missing, recordId } from "@assay/records";
import type {
  AnyRecord,
  ArtifactRecord,
  AssessmentRecord,
  CriterionResult,
  EvaluationRecord,
  Metric,
  ObservationRecord,
  RecordId,
  RunRecord,
} from "@assay/records";

// A hand-built population for the cases the reference source cannot write: a trial that replays
// another, a case with a missing digest, a criterion that one evaluation lacks, an expected trial that
// was never run. The records are built directly and imported with `store.importRecords`; they are
// invented, and shaped the way an adapter would emit them.

const digestOf = (seed: string) => `sha256:${createHash("sha256").update(seed).digest("hex")}` as const;

export interface DirectTrial {
  /** Default: the trial's position in its case. */
  readonly repetition?: number;
  /** Default `completed`. */
  readonly outcome?: ObservationRecord["outcome"];
  /**
   * The criteria results of the trial's evaluation. Absent: the trial is observed but is not a member
   * of the population (unassessed).
   */
  readonly results?: Readonly<Record<string, CriterionResult["state"]>>;
  /** This trial reuses the observation at that repetition of the same case: it is not an independent repetition. */
  readonly replaysRepetition?: number;
  /** Seed of the expectation digest the evaluation was made against; null records it as missing. Default `v1`. */
  readonly expectations?: string | null;
  /**
   * The trial saved an output artifact that Assay holds (custody `captured`), at the locator
   * `<arm>/<case>.<repetition>.txt` of the store's copy area. The bytes are not written; a test that
   * needs them places them. Default none.
   */
  readonly output?: "captured";
}

export interface DirectCase {
  readonly id: string;
  /** The arm the case's trials ran under. Default: the population's arm. */
  readonly armId?: string;
  /** Seed of the scenario digest; null records it as missing. Default: derived from the case id. */
  readonly digest?: string | null;
  readonly trials: readonly DirectTrial[];
}

export interface DirectOptions {
  readonly runId: string;
  readonly suite?: string;
  readonly armId?: string;
  /**
   * The assessment names no arm, so it spans every arm its cases use (set `armId` on a case to use
   * another). Default: the assessment is of `armId` alone.
   */
  readonly armSpanning?: boolean;
  readonly label?: string;
  readonly cases: readonly DirectCase[];
  /** The scorer's code revision; null records it as missing. Default `c0ffee1`. */
  readonly commit?: string | null;
  readonly evaluator?: { readonly id?: string; readonly revision?: string };
  /** Null records it as missing. Default `expectations-v1`. */
  readonly expectationVersion?: string | null;
  /** What the run's scenario digest covers; null records it as missing. Default input only. */
  readonly covers?: readonly ("input" | "expectation" | "dataset_context")[] | null;
  /** How many trials the population could cover; null records it as missing. Default: the number of trials built. */
  readonly expectedTrials?: number | null;
  /** The run's dataset id; null records the dataset as missing. Default `direct-set`. */
  readonly dataset?: string | null;
  readonly metrics?: readonly Metric[];
}

export interface DirectPopulation {
  readonly records: AnyRecord[];
  readonly assessment: RecordId<"assessment">;
  readonly run: RunRecord;
  readonly observations: readonly ObservationRecord[];
  readonly evaluations: readonly EvaluationRecord[];
  /** The artifacts of the trials that saved an output. */
  readonly artifacts: readonly ArtifactRecord[];
}

/** One run, one arm, and one assessment of it, with exactly the trials, digests, and results described. */
export function directPopulation(options: DirectOptions): DirectPopulation {
  const { runId, suite = "answers", armId = "A0" } = options;
  const commit = options.commit === undefined ? "c0ffee1" : options.commit;
  const covers = options.covers === undefined ? (["input"] as const) : options.covers;

  const run: RunRecord = {
    kind: "run",
    schemaVersion: 1,
    project: "demo",
    suite,
    key: { scheme: "native", runId },
    startedAt: known("2030-05-01T09:00:00Z"),
    completion: known("completed"),
    configuration: known({ mode: "live" }),
    arms: [...new Set([armId, ...options.cases.map((c) => c.armId ?? armId)])].map((id) => ({
      armId: id,
      configuration: known({ arm: id }),
    })),
    sourceState: {
      commit: commit === null ? missing("not recorded") : known(commit),
      dirty: known(false),
      changedPaths: known([]),
    },
    dataset:
      options.dataset === null ? missing("not recorded") : known({ id: options.dataset ?? "direct-set" }),
    scenarioDigestCovers: covers === null ? missing("the adapter does not say") : known([...covers]),
    warnings: [],
  };

  const observations: ObservationRecord[] = [];
  const evaluations: EvaluationRecord[] = [];
  const artifacts: ArtifactRecord[] = [];
  const members: AssessmentRecord["members"][number][] = [];
  for (const c of options.cases) {
    const caseArm = c.armId ?? armId;
    const built = new Map<number, ObservationRecord>();
    c.trials.forEach((trial, position) => {
      const repetition = trial.repetition ?? position;
      const replayed = trial.replaysRepetition === undefined ? undefined : built.get(trial.replaysRepetition);
      if (trial.replaysRepetition !== undefined && replayed === undefined) {
        throw new Error(
          `case ${c.id} repetition ${repetition} replays ${trial.replaysRepetition}, which is not built yet`,
        );
      }
      const digest = c.digest === undefined ? digestOf(`scenario:${c.id}`) : c.digest;
      const outputs: ObservationRecord["outputs"] = [];
      if (trial.output === "captured") {
        const name = `${caseArm}/${c.id}.${repetition}.txt`;
        const artifact: ArtifactRecord = {
          kind: "artifact",
          schemaVersion: 1,
          project: "demo",
          scope: runId,
          name,
          contentDigest: digestOf(`${runId}/${name}`),
          size: 1,
          custody: "captured",
          locator: name,
        };
        artifacts.push(artifact);
        outputs.push({ role: "response", artifact: recordId(artifact) });
      }
      const observation: ObservationRecord = {
        kind: "observation",
        schemaVersion: 1,
        project: "demo",
        suite,
        key: { scheme: "native", runId, armId: caseArm, scenarioId: c.id, repetition },
        scenarioDigest: digest === null ? missing("not recorded") : known(digestOf(digest)),
        outcome: trial.outcome ?? "completed",
        ...(trial.outcome === "failed" ? { error: "synthetic failure" } : {}),
        calls:
          replayed === undefined
            ? [{ sequence: 0, origin: "mock", status: "succeeded", cost: { basis: "not_billed" } }]
            : [{ sequence: 0, origin: "replay", status: "succeeded", cost: { basis: "not_billed" } }],
        outputs,
        ...(replayed === undefined ? {} : { derivedFrom: recordId(replayed) }),
      };
      built.set(repetition, observation);
      observations.push(observation);
      if (trial.results === undefined) return;
      const expectations = trial.expectations === undefined ? "v1" : trial.expectations;
      const evaluation: EvaluationRecord = {
        kind: "evaluation",
        schemaVersion: 1,
        project: "demo",
        suite,
        trial: identityKey(observation),
        observation: recordId(observation),
        sourceEvaluationId: `eval-${c.armId === undefined ? "" : `${c.armId}-`}${c.id}-${repetition}`,
        evaluator: {
          id: options.evaluator?.id ?? "gates",
          revision: options.evaluator?.revision ?? "3",
          kind: "deterministic",
          scorerCommit: commit === null ? missing("not attributed") : known(commit),
        },
        expectations:
          expectations === null ? missing("not recorded") : known(digestOf(`expectations:${expectations}`)),
        results: Object.entries(trial.results).map(([criterion, state]) => ({ criterion, state })),
        metrics: [],
      };
      evaluations.push(evaluation);
      members.push({ trial: evaluation.trial, evaluation: recordId(evaluation), basis: "original" });
    });
  }

  const expectedTrials = options.expectedTrials === undefined ? observations.length : options.expectedTrials;
  const assessment: AssessmentRecord = {
    kind: "assessment",
    schemaVersion: 1,
    project: "demo",
    suite,
    run: run.key,
    ...(options.armSpanning === true ? {} : { armId }),
    label: options.label ?? "original",
    evaluator: {
      id: options.evaluator?.id ?? "gates",
      revision: options.evaluator?.revision ?? "3",
      kind: "deterministic",
      scorerCommit: commit === null ? missing("not attributed") : known(commit),
    },
    expectationVersion:
      options.expectationVersion === null
        ? missing("not recorded")
        : known(options.expectationVersion ?? "expectations-v1"),
    settings: {},
    expectedTrials: expectedTrials === null ? missing("not recorded") : known(expectedTrials),
    members: members.sort((a, b) => (a.trial < b.trial ? -1 : a.trial > b.trial ? 1 : 0)),
    metrics: [...(options.metrics ?? [])],
  };
  return {
    records: [run, ...artifacts, ...observations, ...evaluations, assessment],
    assessment: recordId(assessment),
    run,
    observations,
    evaluations,
    artifacts,
  };
}
