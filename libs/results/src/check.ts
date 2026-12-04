import { DIGEST_PATTERN, isTimestamp } from "@assay/records";
import type { Digest, Json } from "@assay/records";
import type { ResultsIssue, ResultsIssueCode } from "./errors";

// A small structural checker for the results format. It is separate from the record validator because
// its problems must be redacted by construction: a path of the format's own field names and a code,
// with no message and no text taken from the source.

export interface Schema<T> {
  readonly check: (value: unknown, path: string, issues: ResultsIssue[]) => void;
  /** Phantom marker carrying the checked type. Never set at runtime. */
  readonly _type?: T;
}

export interface OptionalSchema<T> extends Schema<T> {
  readonly optional: true;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

type Shape = Record<string, Schema<unknown>>;
type OptionalKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends OptionalSchema<unknown> ? K : never;
}[keyof S];
type ObjectOf<S extends Shape> = {
  readonly [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]>;
} & { readonly [K in OptionalKeys<S>]?: Infer<S[K]> };

export function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  return path === "" ? key : `${path}.${key}`;
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const leaf = <T>(of: (value: unknown) => ResultsIssueCode | undefined): Schema<T> => ({
  check(value, path, issues) {
    const code = of(value);
    if (code !== undefined) issues.push({ path, code });
  },
});

const string = (accepts: (value: string) => boolean): Schema<string> =>
  leaf((value) =>
    typeof value !== "string" ? "invalid_type" : accepts(value) ? undefined : "invalid_value",
  );

/** A non-blank string. */
export const text = (): Schema<string> => string((value) => value.trim() !== "");

/**
 * A name: letters, digits and `. _ : / + @ = , ~ -`, starting with a letter or digit, at most 200
 * characters. No spaces, so a sentence or a quotation cannot pass as an id.
 */
export const name = (): Schema<string> =>
  string((value) => /^[A-Za-z0-9][A-Za-z0-9._:/+@=,~-]{0,199}$/.test(value));

export const digest = (): Schema<Digest> => string((value) => DIGEST_PATTERN.test(value)) as Schema<Digest>;

export const timestamp = (): Schema<string> => string(isTimestamp);

export const bool = (): Schema<boolean> =>
  leaf((value) => (typeof value === "boolean" ? undefined : "invalid_type"));

export const num = (): Schema<number> =>
  leaf((value) => (typeof value === "number" && Number.isFinite(value) ? undefined : "invalid_type"));

export const count = (): Schema<number> =>
  leaf((value) =>
    typeof value !== "number" || !Number.isInteger(value)
      ? "invalid_type"
      : value < 0
        ? "invalid_value"
        : undefined,
  );

export const literal = <const L extends string>(expected: L): Schema<L> =>
  leaf((value) => (value === expected ? undefined : "invalid_value"));

export const oneOf = <const V extends string>(allowed: readonly V[]): Schema<V> =>
  leaf((value) =>
    typeof value === "string" && (allowed as readonly string[]).includes(value) ? undefined : "invalid_value",
  );

export const optional = <T>(inner: Schema<T>): OptionalSchema<T> => ({ optional: true, check: inner.check });

export const arr = <T>(item: Schema<T>, options: { readonly min?: number } = {}): Schema<readonly T[]> => ({
  check(value, path, issues) {
    if (!Array.isArray(value)) {
      issues.push({ path, code: "invalid_type" });
      return;
    }
    if (value.length < (options.min ?? 0)) issues.push({ path, code: "invalid_value" });
    value.forEach((entry, index) => {
      item.check(entry, join(path, index), issues);
    });
  },
});

/** An object with exactly the declared fields. */
export const obj = <S extends Shape>(shape: S): Schema<ObjectOf<S>> => ({
  check(value, path, issues) {
    if (!isObject(value)) {
      issues.push({ path, code: "invalid_type" });
      return;
    }
    for (const [key, schema] of Object.entries(shape)) {
      if (!Object.hasOwn(value, key)) {
        if ((schema as Partial<OptionalSchema<unknown>>).optional !== true) {
          issues.push({ path: join(path, key), code: "missing_field" });
        }
        continue;
      }
      schema.check(value[key], join(path, key), issues);
    }
    Object.keys(value).forEach((key, index) => {
      if (!Object.hasOwn(shape, key)) {
        issues.push({ path: join(path, `<key ${index + 1}>`), code: "unknown_field" });
      }
    });
  },
});

/** How many objects and arrays a free JSON value may hold one inside another. */
const MAX_JSON_DEPTH = 64;

/**
 * What is wrong inside a parsed JSON value: a number that is not finite, or nesting past the limit.
 * It never recurses past the limit, so no source can exhaust the stack here or in what reads the
 * value afterwards.
 */
function jsonProblem(value: unknown, depth = 1): ResultsIssueCode | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? undefined : "invalid_value";
  if (typeof value !== "object" || value === null) return undefined;
  if (depth > MAX_JSON_DEPTH) return "too_deep";
  for (const entry of Object.values(value)) {
    const problem = jsonProblem(entry, depth + 1);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/** Any parsed JSON value. A problem inside it is reported at the field, never at a path within it. */
export const json = (): Schema<Json> => leaf((value) => jsonProblem(value));

export const jsonObject = (): Schema<{ readonly [key: string]: Json }> =>
  leaf((value) => (!isObject(value) ? "invalid_type" : jsonProblem(value)));

export type KnownValue<T> =
  { readonly state: "known"; readonly value: T } | { readonly state: "missing"; readonly reason: string };

/** `{"state": "known", "value": ...}` or `{"state": "missing", "reason": ...}`: never absent or blank. */
export const knownOf = <T>(value: Schema<T>, reason: Schema<string> = text()): Schema<KnownValue<T>> => {
  const present = obj({ state: literal("known"), value });
  const absent = obj({ state: literal("missing"), reason });
  return {
    check(input, path, issues) {
      if (!isObject(input)) issues.push({ path, code: "invalid_type" });
      else if (input.state === "known") present.check(input, path, issues);
      else if (input.state === "missing") absent.check(input, path, issues);
      else {
        issues.push({
          path: join(path, "state"),
          code: Object.hasOwn(input, "state") ? "invalid_value" : "missing_field",
        });
      }
    },
  };
};
