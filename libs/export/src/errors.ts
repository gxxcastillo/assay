import type { Refusal } from "@assay/adapter-contract";
import type { AccessDecision } from "@assay/store";

// Every refusal is a typed error that says why. None of them leaves a file behind or sends anything.

/** The selection is empty, or names something that cannot be exported. Nothing was read or written. */
export class ExportSelectionError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`the export selection is not usable: ${problems.join("; ")}`);
    this.name = "ExportSelectionError";
    this.problems = problems;
  }
}

/**
 * The hosted gate refused: the project is restricted, or has not enabled that destination, or both.
 * `refusals` holds every reason, each with its check.
 */
export class ExportRefusedError extends Error {
  readonly refusals: readonly Refusal[];
  readonly restriction: Extract<AccessDecision, { allowed: false }> | undefined;

  constructor(refusals: readonly Refusal[], restriction?: Extract<AccessDecision, { allowed: false }>) {
    super(`export refused, nothing was read or sent: ${refusals.map((r) => r.reason).join("; ")}`);
    this.name = "ExportRefusedError";
    this.refusals = refusals;
    this.restriction = restriction;
  }

  get restricted(): boolean {
    return this.restriction !== undefined;
  }
}

/**
 * The project enabled a hosted destination and the gate allowed the export, but this build has no
 * hosted transport, so nothing was read or sent. This is the only outcome of an allowed hosted export.
 */
export class HostedTransportNotImplementedError extends Error {
  readonly destination: string;

  constructor(destination: string) {
    super(
      `not implemented: no hosted transport exists, so nothing was sent to ${JSON.stringify(destination)}; export to a local file instead`,
    );
    this.name = "HostedTransportNotImplementedError";
    this.destination = destination;
  }
}

/** The local destination cannot be used. Nothing was read from the store and nothing was written. */
export class ExportDestinationError extends Error {
  readonly path: string;

  constructor(path: string, why: string) {
    super(`cannot export to ${path}: ${why}`);
    this.name = "ExportDestinationError";
    this.path = path;
  }
}
