import { readAdditionArtifactName, readAdditionSourceId } from "@assay/records";
import type { ObservationKey } from "@assay/records";

/** A trial's key in words: `A0-base / sc-01 / 0` for a native trial, the case label for a legacy one. */
export function describeKey(key: ObservationKey): string {
  return key.scheme === "native" ? `${key.armId} / ${key.scenarioId} / ${key.repetition}` : key.caseKey;
}

/** A source id in words. Only an addition's is encoded; any other is returned as it is. */
export function describeSourceId(sourceId: string): string {
  const read = readAdditionSourceId(sourceId);
  return read === undefined ? sourceId : `addition ${read.addition} to ${read.executionId}`;
}

function describeArtifactName(name: string): string {
  const read = readAdditionArtifactName(name);
  return read === undefined ? name : `addition ${read.addition}: ${read.path}`;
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
      const kind = identity.slice(0, colon);
      const words = parts.map((part) => (part === null ? "-" : String(part)));
      // The source id and the artifact name are the last part of their identity.
      const last = words.length - 1;
      if (kind === "source") words[last] = describeSourceId(words[last] ?? "");
      if (kind === "artifact") words[last] = describeArtifactName(words[last] ?? "");
      return `${kind} ${words.join(" / ")}`;
    }
  } catch {
    // not the expected shape; fall through to the raw text
  }
  return identity;
}
