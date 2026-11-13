import type { ObservationKey } from "@assay/records";

/** A trial's key in words: `A0-base / sc-01 / 0` for a native trial, the case label for a legacy one. */
export function describeKey(key: ObservationKey): string {
  return key.scheme === "native" ? `${key.armId} / ${key.scenarioId} / ${key.repetition}` : key.caseKey;
}

/**
 * An identity key in words. Identity keys are `kind:` followed by canonical JSON of the identifying
 * parts; this joins the parts, for example `observation demo / answers / alpha / A0-base / sc-01 / 0`.
 */
export function describeIdentity(identity: string): string {
  const colon = identity.indexOf(":");
  if (colon < 0) return identity;
  try {
    const parts: unknown = JSON.parse(identity.slice(colon + 1));
    if (Array.isArray(parts)) {
      return `${identity.slice(0, colon)} ${parts.map((part) => (part === null ? "-" : String(part))).join(" / ")}`;
    }
  } catch {
    // not the expected shape; fall through to the raw text
  }
  return identity;
}
