import type { Refusal } from "@assay/adapter-contract";
import type { OperationUsage } from "@assay/records";
import type { AccessDecision } from "@assay/store";

// Every refusal the library makes is a typed error that says why. None of them leaves anything stored.
// The three that can happen after the adapter's `assess` returned also carry the `usage` it reported:
// money may have been spent for records that were then not stored, and the person has to be told.

/** The adapter does not offer `assess`, so there is nothing to dispatch. */
export class AssessNotOfferedError extends Error {
  readonly adapter: string;

  constructor(adapter: string) {
    super(`adapter ${JSON.stringify(adapter)} does not offer assess, so it cannot rescore saved evidence`);
    this.name = "AssessNotOfferedError";
    this.adapter = adapter;
  }
}

/** The request itself is malformed (a blank label, a timestamp that is not one). Nothing was read. */
export class InvalidAssessmentRequestError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`the assessment request is not valid: ${problems.join("; ")}`);
    this.name = "InvalidAssessmentRequestError";
    this.problems = problems;
  }
}

/** The assessment to rescore is not a stored assessment version. */
export class BasisNotFoundError extends Error {
  readonly id: string;

  constructor(id: string, found: string | null) {
    super(
      found === null
        ? `no assessment ${JSON.stringify(id)} is stored: name the assessment to rescore by its record id (assessment:sha256:...)`
        : `${JSON.stringify(id)} is a ${found} record, not an assessment: name the assessment to rescore by its record id`,
    );
    this.name = "BasisNotFoundError";
    this.id = id;
  }
}

/**
 * The stored evidence cannot be reassessed as it stands (the run is not stored, nothing was saved per
 * case, a version is in conflict). `problems` names each one.
 */
export class EvidenceNotUsableError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`the saved evidence cannot be reassessed: ${problems.join("; ")}`);
    this.name = "EvidenceNotUsableError";
    this.problems = problems;
  }
}

/** Why the permission check of a dispatch said no, kept apart so a caller can tell them. */
export interface PermissionDenial {
  /** The store is restricted; evidence was not read. */
  readonly restriction?: Extract<AccessDecision, { allowed: false }>;
  /** What the evidence itself states about repeated judgment, each with where it was stated. */
  readonly protocol: readonly { readonly where: string; readonly reason: string }[];
}

/**
 * The dispatch gate refused. `refusals` holds every reason that applies, together (permission,
 * destination opt-in, spend authorization, spend control), each with its check.
 */
export class DispatchRefusedError extends Error {
  readonly operation: string;
  readonly refusals: readonly Refusal[];
  readonly denial: PermissionDenial;

  constructor(operation: string, refusals: readonly Refusal[], denial: PermissionDenial) {
    super(`${operation} refused: ${refusals.map((r) => r.reason).join("; ")}`);
    this.name = "DispatchRefusedError";
    this.operation = operation;
    this.refusals = refusals;
    this.denial = denial;
  }

  /** The project is restricted. */
  get restricted(): boolean {
    return this.denial.restriction !== undefined;
  }

  /** The evidence's protocol forbids the reassessment. */
  get protocolRefused(): boolean {
    return this.denial.protocol.length > 0;
  }
}

export interface ArtifactProblem {
  /** The artifact's scope and name. */
  readonly artifact: string;
  /** The trial (observation identity) whose output it is. */
  readonly trial: string;
  readonly availability: "changed" | "missing" | "unverifiable" | "deleted";
  readonly reason: string;
}

/** An output the scorer would read is missing, changed, deleted, or cannot be checked. Nothing was scored. */
export class ArtifactsNotVerifiedError extends Error {
  readonly problems: readonly ArtifactProblem[];

  constructor(problems: readonly ArtifactProblem[]) {
    const shown = problems
      .slice(0, 5)
      .map((p) => `${p.artifact} is ${p.availability} (${p.reason})`)
      .join("; ");
    const more = problems.length > 5 ? `; and ${problems.length - 5} more` : "";
    super(`the saved outputs cannot be rescored, ${problems.length} not as recorded: ${shown}${more}`);
    this.name = "ArtifactsNotVerifiedError";
    this.problems = problems;
  }
}

/** The adapter returned records that are not a new assessment of what it was handed. Nothing was stored. */
export class InvalidAssessOutputError extends Error {
  readonly adapter: string;
  readonly problems: readonly string[];
  /** What the adapter reported it used before returning; incurred even though nothing was stored. */
  readonly usage: OperationUsage | undefined;

  constructor(adapter: string, problems: readonly string[], usage?: OperationUsage) {
    const shown = problems.slice(0, 5).join("; ");
    const more = problems.length > 5 ? `; and ${problems.length - 5} more` : "";
    super(`adapter ${JSON.stringify(adapter)} returned an assessment Assay cannot accept: ${shown}${more}`);
    this.name = "InvalidAssessOutputError";
    this.adapter = adapter;
    this.problems = problems;
    this.usage = usage;
  }
}

/**
 * The new assessment or one of its evaluations has the identity of a stored record with different
 * content. Storing it would put a second version beside that record; a rescore never does. Choose
 * another label (or evaluator revision) for a different result.
 */
export class AssessmentIdentityTakenError extends Error {
  readonly identities: readonly string[];
  /**
   * Whether the adapter's `assess` had already run when the clash was found. False means it was
   * found before anything was dispatched, so the adapter was not run at all. True means it ran, and
   * even when it reported no usage (it cannot spend) its scoring was done for nothing stored.
   */
  readonly afterRun: boolean;
  /** What the adapter reported it used, when it ran and reported something valid. */
  readonly usage: OperationUsage | undefined;

  constructor(identities: readonly string[], afterRun: boolean, usage?: OperationUsage) {
    super(
      `${identities.length} record(s) of this assessment already exist with different content, so nothing was stored (use another label for a different result): ${identities.slice(0, 3).join("; ")}`,
    );
    this.name = "AssessmentIdentityTakenError";
    this.identities = identities;
    this.afterRun = afterRun;
    this.usage = usage;
  }
}

/** The records were valid but the store could not take them. Nothing was stored; the adapter had already run. */
export class AssessmentNotStoredError extends Error {
  readonly adapter: string;
  readonly usage: OperationUsage | undefined;

  constructor(adapter: string, cause: unknown, usage?: OperationUsage) {
    super(
      `the assessment from adapter ${JSON.stringify(adapter)} could not be stored: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "AssessmentNotStoredError";
    this.adapter = adapter;
    this.usage = usage;
  }
}
