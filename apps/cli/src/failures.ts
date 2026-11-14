import {
  IncompatibleContractError,
  InvalidAdapterError,
  SourceFormatError,
  isAssessRefused,
  isUnsupportedSourceVersion,
} from "@assay/adapter-contract";
import {
  ArtifactsNotVerifiedError,
  AssessNotOfferedError,
  AssessmentIdentityTakenError,
  AssessmentNotStoredError,
  BasisNotFoundError,
  DispatchRefusedError,
  EvidenceNotUsableError,
  InvalidAssessOutputError,
  InvalidAssessmentRequestError,
} from "@assay/assess";
import { AssessmentNotFoundError } from "@assay/compare";
import {
  AmbiguousSubjectError,
  RunNotFoundError,
  SubjectNotFoundError,
  UnknownArmError,
} from "@assay/inspect";
import {
  ImportRejectedError,
  NotAStoreError,
  ProjectRestrictedError,
  StoreBusyError,
  StoreLocationError,
  StoreProjectMismatchError,
  UnsupportedStoreVersionError,
} from "@assay/store";
import type { OperationUsage } from "@assay/records";
import { CliError, EXIT } from "./errors";
import { describeUsage } from "./format-rescore";

const bullets = (items: readonly string[]): string[] => items.map((item) => `  - ${item}`);

/** A refusal's message: a headline, then every reason on a line of its own, so none is hidden behind another. */
const withReasons = (headline: string, reasons: readonly string[]): string =>
  [headline, ...bullets(reasons)].join("\n");

/** Every reason a dispatch was refused, and what the person can do about each kind. */
function dispatchRefusal(error: DispatchRefusedError): CliError {
  // Each reason of the gate on a line of its own; the protocol statements behind a permission refusal
  // are listed under it, each with where it was made.
  const reasons = error.refusals.map((r) =>
    r.check === "permission" && error.denial.protocol.length > 0
      ? [
          `${r.check}: ${r.reason}`,
          ...error.denial.protocol.map((s) => `    stated in ${s.where}: ${s.reason}`),
        ].join("\n")
      : `${r.check}: ${r.reason}`,
  );
  const checks = new Set(error.refusals.map((r) => r.check));
  const hints: string[] = [];
  if (error.restricted) {
    hints.push("run `assay unrestrict` if you are allowed to lift the restriction.");
  }
  if (error.protocolRefused) {
    hints.push(
      "the protocol is the project's and Assay reads it from the evidence; it is not overridden here.",
    );
  }
  if (checks.has("destination_opt_in")) {
    hints.push(
      "the CLI has no setting that enables a hosted destination, so this adapter cannot be dispatched.",
    );
  }
  if (checks.has("spend_authorization")) {
    hints.push("pass --authorize-spend (and --spend-cap <usd>) only if you mean to spend money.");
  }
  if (checks.has("spend_control")) {
    hints.push("the adapter cannot honor a spend cap, so it is refused rather than run uncapped.");
  }
  hints.push("nothing was run or stored.");
  return new CliError(
    error.restricted ? EXIT.restricted : EXIT.refused,
    withReasons(`${error.operation} refused, ${plural(reasons.length, "reason")}:`, reasons),
    hints.join(" "),
  );
}

/**
 * What to say about money when a result could not be stored after the adapter ran: the usage it
 * reported was incurred whatever happens to the records. `details` carries it to `--json`.
 */
function afterRun(usage: OperationUsage | undefined): { note: string; details?: { usage: OperationUsage } } {
  if (usage === undefined) return { note: "nothing was stored." };
  return {
    note:
      usage.calls === 0
        ? "the adapter reported no calls; nothing was stored."
        : `usage was incurred but nothing was stored: ${describeUsage(usage)}.`,
    details: { usage },
  };
}

const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

/**
 * Sorts whatever a library threw into the message and exit code the person sees. Every refusal the
 * libraries make has its own code; anything else is reported as an internal error with its message.
 */
export function toCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const message = error instanceof Error ? error.message : String(error);

  if (error instanceof DispatchRefusedError) return dispatchRefusal(error);
  if (error instanceof ArtifactsNotVerifiedError) {
    return new CliError(
      EXIT.refused,
      withReasons(
        `rescore refused: ${plural(error.problems.length, "saved output")} not as recorded:`,
        error.problems.map((p) => `${p.artifact} (trial ${p.trial}) is ${p.availability}: ${p.reason}`),
      ),
      "the saved outputs must be exactly the files that were imported; restore them. Nothing was scored or stored.",
    );
  }
  if (error instanceof EvidenceNotUsableError) {
    return new CliError(
      EXIT.refused,
      withReasons("rescore refused: the saved evidence cannot be reassessed:", error.problems),
      "nothing was scored or stored.",
    );
  }
  if (error instanceof AssessmentIdentityTakenError) {
    const { note, details } = afterRun(error.usage);
    return new CliError(
      EXIT.refused,
      withReasons(
        "rescore refused: this assessment already exists with different content, so nothing was stored:",
        error.identities,
      ),
      `use another --label (or another evaluator revision) for a different result; a rescore never adds a second version. ${error.afterRun ? `The adapter had already run: ${note}` : "The adapter was not run."}`,
      details === undefined ? undefined : { details },
    );
  }
  if (error instanceof AssessmentNotStoredError) {
    const { note, details } = afterRun(error.usage);
    return new CliError(
      EXIT.store,
      message,
      `the adapter had already run: ${note}`,
      details === undefined ? undefined : { details },
    );
  }
  if (isAssessRefused(error)) {
    return new CliError(
      EXIT.refused,
      message,
      "the adapter refused before scoring anything; nothing was stored.",
    );
  }
  // An output that changed between verification and the scorer reading it (named, as the adapter may hold another copy of the class).
  if (error instanceof Error && error.name === "ArtifactReadError") {
    return new CliError(
      EXIT.refused,
      `rescore refused: ${message}`,
      "a saved output changed while it was being read; restore it. Nothing was stored.",
    );
  }
  if (error instanceof InvalidAssessmentRequestError) {
    return new CliError(
      EXIT.usage,
      withReasons("the rescore request is not valid:", error.problems),
      "nothing was read or stored.",
    );
  }
  if (error instanceof BasisNotFoundError) return new CliError(EXIT.notFound, message);
  if (error instanceof AssessNotOfferedError) {
    return new CliError(
      EXIT.adapter,
      message,
      "the adapter declares no assess operation; add one to the project's adapter to rescore.",
    );
  }
  if (error instanceof InvalidAssessOutputError) {
    const { note, details } = afterRun(error.usage);
    return new CliError(
      EXIT.adapter,
      withReasons(
        `adapter ${JSON.stringify(error.adapter)} returned an assessment Assay cannot accept (${plural(error.problems.length, "problem")}):`,
        error.problems,
      ),
      `this is a fault in the adapter's assess, not in the evidence. ${note}`,
      details === undefined ? undefined : { details },
    );
  }
  if (error instanceof IncompatibleContractError) {
    return new CliError(
      EXIT.adapter,
      message,
      "nothing was read or stored; update the adapter or this Assay so the contract versions agree",
    );
  }
  if (error instanceof InvalidAdapterError) return new CliError(EXIT.adapter, message);
  if (isUnsupportedSourceVersion(error)) {
    return new CliError(
      EXIT.source,
      message,
      "nothing was stored; the source is of a version the adapter does not read",
    );
  }
  // By name as well as class: an adapter built against another copy of the contract package throws its own.
  if (error instanceof SourceFormatError || (error instanceof Error && error.name === "SourceFormatError")) {
    return new CliError(EXIT.source, message);
  }
  if (error instanceof ImportRejectedError) {
    return new CliError(
      EXIT.adapter,
      message,
      "the adapter produced records the store refuses; this is a fault in the adapter, not in the source",
    );
  }
  if (error instanceof ProjectRestrictedError) {
    return new CliError(
      EXIT.restricted,
      message,
      "evidence is not shown while the project is restricted; run `assay unrestrict` if you are allowed to lift it",
    );
  }
  if (error instanceof UnsupportedStoreVersionError) return new CliError(EXIT.store, message);
  if (
    error instanceof NotAStoreError ||
    error instanceof StoreProjectMismatchError ||
    error instanceof StoreLocationError
  ) {
    return new CliError(EXIT.store, message);
  }
  if (error instanceof StoreBusyError) {
    return new CliError(
      EXIT.store,
      message,
      "imports are idempotent, so the command can simply be run again",
    );
  }
  if (
    error instanceof AssessmentNotFoundError ||
    error instanceof RunNotFoundError ||
    error instanceof SubjectNotFoundError ||
    error instanceof UnknownArmError
  ) {
    return new CliError(EXIT.notFound, message);
  }
  if (error instanceof AmbiguousSubjectError) {
    return new CliError(EXIT.notFound, message, "give a record id (or a longer prefix of one) to be exact");
  }
  return new CliError(EXIT.internal, message);
}
