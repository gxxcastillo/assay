import { createHash } from "node:crypto";
import { isPlainObject } from "./check";

/** A content digest: the algorithm, a colon, and 64 lowercase hex characters. */
export type Digest = `sha256:${string}`;

export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * Serializes a JSON-compatible value to one canonical text: object keys sorted, no insignificant
 * whitespace, object members whose value is `undefined` omitted. Values JSON cannot represent
 * faithfully (non-finite numbers, bigint, functions, dates, maps, class instances, `undefined` in
 * an array) throw instead of being silently altered, so equal text means equal content.
 */
export function canonicalJson(value: unknown): string {
  return write(value, "$");
}

function write(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`${path}: cannot canonicalize a non-finite number`);
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new TypeError(`${path}: cannot canonicalize a value of type ${typeof value}`);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry, index) => write(entry, `${path}[${index}]`)).join(",")}]`;
  }
  if (!isPlainObject(value)) throw new TypeError(`${path}: cannot canonicalize a non-plain object`);
  const members: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (entry === undefined) continue;
    members.push(`${JSON.stringify(key)}:${write(entry, `${path}.${key}`)}`);
  }
  return `{${members.join(",")}}`;
}

/** The SHA-256 digest of a value's canonical JSON. */
export function digestJson(value: unknown): Digest {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}
