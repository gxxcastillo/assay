import type { Issue } from "./check";
import { isPlainObject } from "./check";
import type { AnyRecord, RecordKind } from "./records";
import { RECORD_KINDS, RECORD_SCHEMAS, SUPPORTED_SCHEMA_VERSIONS } from "./records";

export type ValidationResult =
  | { readonly ok: true; readonly record: AnyRecord }
  | { readonly ok: false; readonly issues: readonly Issue[] };

/**
 * Checks an unknown value (typically parsed JSON) against the record contract. Every problem found
 * is reported with its path. A record whose kind or schema version this library does not support is
 * refused with a single `unknown_kind` or `unsupported_schema_version` issue before anything else
 * about it is interpreted.
 */
export function validateRecord(input: unknown): ValidationResult {
  const fail = (...issues: Issue[]): ValidationResult => ({ ok: false, issues });
  if (!isPlainObject(input)) {
    return fail({ path: "", code: "invalid_type", message: "a record must be a JSON object" });
  }
  const kind = input.kind;
  if (typeof kind !== "string" || !(RECORD_KINDS as readonly string[]).includes(kind)) {
    return fail({
      path: "kind",
      code: Object.hasOwn(input, "kind") ? "unknown_kind" : "missing_field",
      message: `kind must be one of ${RECORD_KINDS.join(", ")}`,
    });
  }
  const recordKind = kind as RecordKind;
  const supported = SUPPORTED_SCHEMA_VERSIONS[recordKind];
  if (!Object.hasOwn(input, "schemaVersion")) {
    return fail({
      path: "schemaVersion",
      code: "missing_field",
      message: `a ${kind} record must state its schemaVersion`,
    });
  }
  if (!supported.includes(input.schemaVersion as number)) {
    return fail({
      path: "schemaVersion",
      code: "unsupported_schema_version",
      message: `${kind} schemaVersion ${JSON.stringify(input.schemaVersion)} is not supported (supported: ${supported.join(", ")})`,
    });
  }
  const issues: Issue[] = [];
  RECORD_SCHEMAS[recordKind].check(input, "", issues);
  return issues.length === 0 ? { ok: true, record: input as unknown as AnyRecord } : { ok: false, issues };
}

export class RecordValidationError extends Error {
  readonly issues: readonly Issue[];

  constructor(issues: readonly Issue[]) {
    const shown = issues
      .slice(0, 5)
      .map((issue) => `${issue.path === "" ? "(record)" : issue.path}: ${issue.message}`)
      .join("; ");
    const more = issues.length > 5 ? `; and ${issues.length - 5} more` : "";
    super(`invalid record: ${shown}${more}`);
    this.name = "RecordValidationError";
    this.issues = issues;
  }
}

/** Like `validateRecord`, but returns the record or throws a `RecordValidationError`. */
export function parseRecord(input: unknown): AnyRecord {
  const result = validateRecord(input);
  if (!result.ok) throw new RecordValidationError(result.issues);
  return result.record;
}
