import type { AnyRecord, AssessmentRecord, ObservationRecord, Origin, RecordId } from "./records";

/**
 * The origin of an observation, derived from its calls: the single origin they share, `mixed` when
 * they differ, and, for an observation with no calls, `replay` if it derives from another
 * observation and `none` otherwise.
 */
export function observationOrigin(observation: ObservationRecord): Origin | "mixed" | "none" {
  const origins = new Set(observation.calls.map((c) => c.origin));
  if (origins.size === 0) return observation.derivedFrom === undefined ? "none" : "replay";
  const [only] = origins;
  return origins.size === 1 && only !== undefined ? only : "mixed";
}

/** False for a reused or replayed observation, which must not count as another repetition. */
export function isIndependentRepetition(observation: ObservationRecord): boolean {
  return observation.derivedFrom === undefined;
}

export interface MembershipSummary {
  readonly total: number;
  readonly original: number;
  readonly amended: number;
  readonly carriedForward: number;
  /** Trials the population could cover but does not hold, when the expectation is known. */
  readonly unassessed: number | undefined;
}

/** Counts how a population's members got there, so partial review stays visible. */
export function summarizeMembership(assessment: AssessmentRecord): MembershipSummary {
  const count = (basis: string): number => assessment.members.filter((m) => m.basis === basis).length;
  const total = assessment.members.length;
  return {
    total,
    original: count("original"),
    amended: count("amended"),
    carriedForward: count("carried_forward"),
    unassessed:
      assessment.expectedTrials.state === "known" ? assessment.expectedTrials.value - total : undefined,
  };
}

/** How one record refers to the exact stored version of another. */
export type ReferenceRelation =
  "source" | "output" | "derived_from" | "observation" | "supersedes" | "member";

export interface Reference {
  readonly relation: ReferenceRelation;
  readonly id: RecordId;
}

/**
 * The exact record versions a record points at, in the order the record states them. Keys that name
 * a logical identity instead (an observation's run, an evaluation's `trial`) are not references.
 */
export function recordReferences(record: AnyRecord): Reference[] {
  const found: Reference[] = [];
  const add = (relation: ReferenceRelation, id: RecordId | undefined): void => {
    if (id !== undefined) found.push({ relation, id });
  };
  add("source", record.kind === "source" ? undefined : record.source);
  switch (record.kind) {
    case "observation":
      for (const output of record.outputs) add("output", output.artifact);
      add("derived_from", record.derivedFrom);
      break;
    case "evaluation":
      add("observation", record.observation);
      add("supersedes", record.supersedes);
      break;
    case "assessment":
      for (const member of record.members) add("member", member.evaluation);
      add("supersedes", record.supersedes);
      break;
    case "source":
    case "run":
    case "artifact":
      break;
  }
  return found;
}
