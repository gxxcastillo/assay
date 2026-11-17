import {
  IncompatibleContractError,
  InvalidAdapterError,
  SourceFormatError,
  isUnsupportedSourceVersion,
} from "@assay/adapter-contract";
import {
  ImportRejectedError,
  NotAStoreError,
  StoreBusyError,
  StoreLocationError,
  StoreNeedsUpgradeError,
  StoreProjectMismatchError,
  UnsupportedStoreVersionError,
} from "@assay/store";
import { RecordingConfigError } from "./project";

// One plain-language line for a recording that failed, for a caller that prints a warning and keeps
// its own exit code. It says what happened, that the evidence files are safe, and that importing the
// same files again is safe. It names no command (the caller appends its own retry command) and quotes
// no record content: only errors that carry paths and reasons, not evidence, are quoted.

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** By class and by name: an error from another copy of a package is still the same error. */
const is = (error: unknown, type: abstract new (...args: never[]) => Error, name: string): boolean =>
  error instanceof type || (error instanceof Error && error.name === name);

const SAFE =
  "The evidence on disk is untouched, and importing the same files again is safe: an import is idempotent.";

function what(error: unknown): string {
  if (is(error, ImportRejectedError, "ImportRejectedError")) {
    const found = (error as { issues?: unknown }).issues;
    const issues = Array.isArray(found) ? (found as readonly { code?: unknown }[]) : [];
    const codes = [...new Set(issues.map((issue) => issue?.code).filter((c) => typeof c === "string"))];
    const count = `${issues.length} problem${issues.length === 1 ? "" : "s"}`;
    return `the evidence was not recorded because the store refused it as a whole (${codes.length === 0 ? count : `${count}: ${codes.join(", ")}`}); nothing was stored, and the same files will be refused until the adapter is fixed`;
  }
  if (is(error, StoreBusyError, "StoreBusyError")) {
    return `the evidence was not recorded because the store is in use by another writer (${oneLine((error as Error).message)})`;
  }
  if (
    is(error, UnsupportedStoreVersionError, "UnsupportedStoreVersionError") ||
    is(error, StoreNeedsUpgradeError, "StoreNeedsUpgradeError") ||
    is(error, NotAStoreError, "NotAStoreError") ||
    is(error, StoreProjectMismatchError, "StoreProjectMismatchError") ||
    is(error, StoreLocationError, "StoreLocationError") ||
    is(error, RecordingConfigError, "RecordingConfigError") ||
    is(error, SourceFormatError, "SourceFormatError") ||
    is(error, IncompatibleContractError, "IncompatibleContractError") ||
    is(error, InvalidAdapterError, "InvalidAdapterError") ||
    isUnsupportedSourceVersion(error)
  ) {
    return `the evidence was not recorded: ${oneLine((error as Error).message)}`;
  }
  const name = error instanceof Error && error.name !== "" ? error.name : "an unexpected error";
  return `the evidence was not recorded because of ${name}`;
}

/**
 * One line describing why `recordEvidence` failed, for a warning. It carries the message only of the
 * errors whose messages hold paths and reasons and never evidence (the store's, the contract's, the
 * configuration's); for a refused batch it gives the number and kind of problems, not their text; for
 * anything else it gives only the error's name.
 */
export function describeRecordingFailure(error: unknown): string {
  const text = what(error).replace(/[.\s]+$/, "");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}. ${SAFE}`;
}
