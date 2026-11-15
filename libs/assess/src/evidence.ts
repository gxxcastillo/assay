import type { AssessedOutput, AssessedTrial } from "@assay/adapter-contract";
import { readArtifact, verifyWhere } from "@assay/artifacts";
import type {
  ArtifactRecord,
  AssessmentRecord,
  EvaluationRecord,
  ObservationRecord,
  RecordId,
  RunRecord,
} from "@assay/records";
import { describeDeletion } from "@assay/store";
import type { CopyDeletion, Store, StoredEntry, Versioned } from "@assay/store";
import { ArtifactsNotVerifiedError, BasisNotFoundError, EvidenceNotUsableError } from "./errors";
import type { ArtifactProblem } from "./errors";

// Reading the saved evidence a reassessment starts from, and verifying the outputs the scorer would
// read. Nothing here writes; every store read is made after the caller has checked access.

export interface Evidence {
  readonly basis: StoredEntry<AssessmentRecord>;
  readonly run: Versioned<RunRecord>;
  /** Where the run was read from; artifacts are verified under these. */
  readonly roots: readonly string[];
  /** Assay's own copy area; a captured artifact is looked for here and only here. */
  readonly copyArea: string;
  readonly observations: readonly Versioned<ObservationRecord>[];
  /** The basis's member evaluation for each trial it holds. */
  readonly evaluations: ReadonlyMap<
    string,
    {
      id: RecordId<"evaluation">;
      record: EvaluationRecord;
      basis: AssessmentRecord["members"][number]["basis"];
    }
  >;
  /** Each output artifact the scorer could read, by artifact record id. */
  readonly artifacts: ReadonlyMap<RecordId<"artifact">, ArtifactRecord>;
  /** The output artifacts whose Assay copy the user deleted: they can no longer be read, whatever is at the locator. */
  readonly deleted: ReadonlyMap<RecordId<"artifact">, CopyDeletion>;
}

/** The assessment being reassessed and its run, read first because the protocol is stated in them. */
export interface Basis {
  readonly basis: StoredEntry<AssessmentRecord>;
  /** Absent when the run's record is not stored. */
  readonly run: Versioned<RunRecord> | undefined;
}

export function readBasis(store: Store, id: RecordId<"assessment">): Basis {
  const found = store.getVersion(id);
  if (found === undefined) throw new BasisNotFoundError(id, null);
  if (found.record.kind !== "assessment") throw new BasisNotFoundError(id, found.record.kind);
  const basis = found as StoredEntry<AssessmentRecord>;
  return { basis, run: store.getRun({ suite: basis.record.suite, key: basis.record.run })?.evidence };
}

/** Reads the trials in scope and the evaluations the assessment holds; refuses evidence that cannot be reassessed. */
export function loadEvidence(store: Store, { basis, run }: Basis): Evidence {
  const assessment = basis.record;
  const problems: string[] = [];
  if (basis.conflict) problems.push("the assessment has conflicting stored versions");

  const runRef = { suite: assessment.suite, key: assessment.run };
  if (run === undefined)
    throw new EvidenceNotUsableError([...problems, "the assessment's run is not stored"]);
  if (run.conflict) problems.push("the run has conflicting stored versions");

  const observations = store.listObservations({
    run: runRef,
    ...(assessment.armId === undefined ? {} : { armId: assessment.armId }),
  });
  if (observations.length === 0) {
    problems.push("no saved trials: the evidence keeps no per-case outputs to rescore");
  }
  for (const observation of observations) {
    if (observation.conflict) problems.push(`trial ${observation.identity} has conflicting stored versions`);
  }

  // The scorer must see the population the assessment judged: a member whose trial is not among the
  // saved observations in scope (missing, or of another arm) would leave the rescore over fewer trials.
  const held = new Set(observations.map((o) => o.identity));
  const absent = assessment.members.map((m) => m.trial).filter((trial) => !held.has(trial));
  if (absent.length > 0) {
    problems.push(
      `${absent.length} trial(s) of the assessment have no saved observation in scope, so the rescore would not cover the population it judged: ${absent.slice(0, 3).join(", ")}${absent.length > 3 ? `, and ${absent.length - 3} more` : ""}`,
    );
  }

  const evaluations = new Map<
    string,
    Evidence["evaluations"] extends ReadonlyMap<string, infer V> ? V : never
  >();
  for (const member of assessment.members) {
    const evaluation = store.getVersion(member.evaluation);
    if (evaluation === undefined || evaluation.record.kind !== "evaluation") {
      problems.push(`member ${member.trial} names an evaluation that is not stored`);
      continue;
    }
    if (evaluation.conflict)
      problems.push(`the evaluation of ${member.trial} has conflicting stored versions`);
    evaluations.set(member.trial, { id: member.evaluation, record: evaluation.record, basis: member.basis });
  }

  const artifacts = new Map<RecordId<"artifact">, ArtifactRecord>();
  for (const observation of observations) {
    for (const output of observation.record.outputs) {
      const stored = store.getVersion(output.artifact);
      if (stored === undefined || stored.record.kind !== "artifact") {
        problems.push(`trial ${observation.identity} names an output artifact that is not stored`);
        continue;
      }
      artifacts.set(output.artifact, stored.record);
    }
  }
  if (problems.length > 0) throw new EvidenceNotUsableError(problems);

  return {
    basis,
    run,
    roots: store.getVersion(run.id)?.locations ?? [],
    copyArea: store.copyArea,
    observations,
    evaluations,
    artifacts,
    deleted: new Map(store.deletions().map((deletion) => [deletion.artifact, deletion])),
  };
}

/** Verified outputs: the place each artifact's bytes were found, by artifact record id. */
export type VerifiedRoots = ReadonlyMap<RecordId<"artifact">, string>;

/**
 * Checks every output of every trial in scope against the bytes now on disk. Refuses, naming each
 * artifact that is missing, changed, or cannot be checked; returns where each one was found.
 */
export async function verifyOutputs(evidence: Evidence): Promise<VerifiedRoots> {
  const where = new Map<RecordId<"artifact">, string>();
  const problems: ArtifactProblem[] = [];
  for (const observation of evidence.observations) {
    for (const output of observation.record.outputs) {
      const record = evidence.artifacts.get(output.artifact);
      if (record === undefined || where.has(output.artifact)) continue;
      const deletion = evidence.deleted.get(output.artifact);
      if (deletion !== undefined) {
        // Recorded, not found: whatever is at the locator now is not the saved output.
        problems.push({
          artifact: `${record.scope}/${record.name}`,
          trial: observation.identity,
          availability: "deleted",
          reason: describeDeletion(deletion),
        });
        continue;
      }
      const { verification, root } = await verifyWhere(
        record,
        record.custody === "captured" ? [evidence.copyArea] : evidence.roots,
      );
      if (
        root !== undefined &&
        (verification.availability === "captured" || verification.availability === "referenced")
      ) {
        where.set(output.artifact, root);
      } else if (
        verification.availability === "changed" ||
        verification.availability === "missing" ||
        verification.availability === "unverifiable"
      ) {
        problems.push({
          artifact: `${record.scope}/${record.name}`,
          trial: observation.identity,
          availability: verification.availability,
          reason: verification.reason,
        });
      }
    }
  }
  if (problems.length > 0) throw new ArtifactsNotVerifiedError(problems);
  return where;
}

const frozen = <T>(value: T): T => {
  const copy = structuredClone(value);
  const freeze = (v: unknown): void => {
    if (typeof v !== "object" || v === null || Object.isFrozen(v)) return;
    Object.freeze(v);
    for (const inner of Object.values(v)) freeze(inner);
  };
  freeze(copy);
  return copy;
};

/** The trials handed to the adapter: frozen copies of the saved records and accessors to verified bytes. */
export function handedTrials(evidence: Evidence, verified: VerifiedRoots): AssessedTrial[] {
  return [...evidence.observations]
    .sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0))
    .map((observation): AssessedTrial => {
      const outputs = observation.record.outputs.map((output): AssessedOutput => {
        const record = frozen(evidence.artifacts.get(output.artifact) as ArtifactRecord);
        const root = verified.get(output.artifact) as string;
        return {
          role: output.role,
          artifact: output.artifact,
          record,
          bytes: () => readArtifact(record, { root }),
        };
      });
      const judged = evidence.evaluations.get(observation.identity);
      return {
        identity: observation.identity,
        id: observation.id,
        observation: frozen(observation.record),
        outputs,
        ...(judged === undefined
          ? {}
          : { judged: { id: judged.id, evaluation: frozen(judged.record), basis: judged.basis } }),
      };
    });
}

export const frozenCopy = frozen;
