import {
  IncompatibleContractError,
  InvalidAdapterError,
  SourceFormatError,
  isUnsupportedSourceVersion,
} from "@assay/adapter-contract";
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
import { CliError, EXIT } from "./errors";

/**
 * Sorts whatever a library threw into the message and exit code the person sees. Every refusal the
 * libraries make has its own code; anything else is reported as an internal error with its message.
 */
export function toCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const message = error instanceof Error ? error.message : String(error);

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
