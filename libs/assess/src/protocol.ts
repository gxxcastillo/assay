import type { Permission } from "@assay/adapter-contract";
import type { AssessmentRecord, Json, RunRecord } from "@assay/records";

// The project's protocol, read from the evidence and never from the adapter: a locked evaluation
// states in `settings.protocol` that a generic rescore is refused, and says so again as a run warning.
// Assay only reads those statements; the protocol itself stays the project's. A protocol is either not
// stated at all or stated as an object whose `generic_rescore` is "permitted" to let a rescore through.

export interface ProtocolStatement {
  readonly where: string;
  readonly reason: string;
}

const isObject = (value: unknown): value is Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const DEFAULT_REASON = "the evidence's protocol does not permit a generic rescore";

/** What was found, briefly: the kind of value, and for text a short prefix, never a long value in full. */
function describe(value: unknown): string {
  if (typeof value === "string") {
    return `the text ${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}...` : value)}`;
  }
  if (value === null) return "null";
  if (Array.isArray(value)) return `a list of ${value.length}`;
  if (isObject(value)) {
    const keys = Object.keys(value);
    return `an object with ${keys.length === 0 ? "no fields" : `fields ${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", ..." : ""}`}`;
  }
  return `${typeof value} ${String(value).slice(0, 40)}`;
}

/**
 * A stated protocol's verdict: undefined only when nothing is stated (`value` is undefined) or when
 * it is an object whose `generic_rescore` is exactly "permitted". Any other shape is a protocol that
 * says something Assay cannot read, which counts as refusing: the statement that matters most must
 * not be lost to a typo, a string such as "locked", or a missing field.
 */
function readProtocol(value: unknown, where: string): ProtocolStatement | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    return {
      where,
      reason: `${where} is ${describe(value)}, not an object with generic_rescore, so it is treated as refusing a generic rescore`,
    };
  }
  const verdict = value.generic_rescore;
  if (verdict === "permitted") return undefined;
  if (verdict === undefined) {
    return {
      where,
      reason: `${where} is stated without generic_rescore (${describe(value)}), so it is treated as refusing a generic rescore`,
    };
  }
  if (verdict === "refused") {
    const reason =
      typeof value.refusal_reason === "string" && value.refusal_reason.trim() !== ""
        ? value.refusal_reason
        : DEFAULT_REASON;
    return { where, reason };
  }
  return {
    where,
    reason: `${where} states generic_rescore as ${describe(verdict)}, which Assay does not recognise, so it is treated as refused`,
  };
}

/** Every statement in the evidence that forbids a generic rescore. */
export function protocolStatements(run: RunRecord | undefined, basis: AssessmentRecord): ProtocolStatement[] {
  const found: (ProtocolStatement | undefined)[] = [];
  const settings = isObject(basis.settings) ? basis.settings : undefined;
  found.push(readProtocol(settings?.protocol, "the assessment's settings.protocol"));
  if (run === undefined) return found.filter((s): s is ProtocolStatement => s !== undefined);
  if (run.configuration.state === "known" && isObject(run.configuration.value)) {
    found.push(readProtocol(run.configuration.value.protocol, "the run's configuration.protocol"));
  }
  for (const warning of run.warnings) {
    if (warning.code !== "locked_evaluation_protocol") continue;
    const details = warning.details;
    if (isObject(details) && details.generic_rescore === "permitted") continue;
    found.push({ where: "the run's locked_evaluation_protocol warning", reason: warning.message });
  }
  return found.filter((s): s is ProtocolStatement => s !== undefined);
}

/** The protocol's part of the permission check: allowed unless the evidence says it is not. */
export function protocolPermission(statements: readonly ProtocolStatement[]): Permission {
  if (statements.length === 0) return { allowed: true };
  const reasons = [...new Set(statements.map((s) => s.reason))];
  return { allowed: false, reason: `the protocol forbids reassessing this evidence: ${reasons.join(" / ")}` };
}
