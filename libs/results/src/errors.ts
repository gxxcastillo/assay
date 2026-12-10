import { SourceFormatError } from "@assay/adapter-contract";
import { RESULTS_FORMAT_VERSION } from "./format";

// A results source is refused with where and why, never with what: a field path and a code. Nothing
// read from the source (a value, an unknown key, a path it names, a parser's excerpt) is quoted, so a
// refusal of private data can be printed and logged.

export type ResultsIssueCode =
  | "invalid_json"
  | "unsupported_version"
  | "invalid_type"
  | "invalid_value"
  | "too_deep"
  | "missing_field"
  | "unknown_field"
  | "unknown_protocol"
  | "unknown_revision"
  | "unknown_metric"
  | "unknown_criterion"
  | "unknown_arm"
  | "unknown_scoring"
  | "unknown_evidence"
  | "duplicate"
  | "inconsistent_denominator"
  | "inconsistent_with_cases"
  | "shared_evaluator"
  | "reserved_code"
  | "cases_not_allowed"
  | "no_cases"
  | "ambiguous_source"
  | "unsafe_path"
  | "unreadable_file"
  | "size_mismatch"
  | "digest_mismatch";

export interface ResultsIssue {
  /**
   * Where the problem is, such as `assessments[1].metrics[0].name`. A line of the cases file is
   * `cases.line[<n>]`, counted from 1. A key the format does not define is named by its position in its
   * object (`<key 3>`), not by its text. Empty for the manifest as a whole.
   */
  readonly path: string;
  readonly code: ResultsIssueCode;
}

const SHOWN = 10;

function describe(issues: readonly ResultsIssue[]): string {
  const shown = issues
    .slice(0, SHOWN)
    .map((issue) => {
      const supported =
        issue.code === "unsupported_version" ? ` (the supported version is ${RESULTS_FORMAT_VERSION})` : "";
      return `${issue.path === "" ? "(manifest)" : issue.path}: ${issue.code}${supported}`;
    })
    .join("; ");
  return issues.length > SHOWN ? `${shown}; and ${issues.length - SHOWN} more` : shown;
}

/**
 * The research results at `location` are refused. It is a `SourceFormatError`, so a caller that handles
 * unreadable sources handles it; `issues` holds every problem found at the step that refused.
 */
export class ResultsFormatError extends SourceFormatError {
  readonly issues: readonly ResultsIssue[];

  constructor(location: string, issues: readonly ResultsIssue[]) {
    super(location, `research results refused: ${describe(issues)}`);
    this.issues = issues;
  }
}
