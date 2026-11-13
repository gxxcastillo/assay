// A small structural validator. Each schema both checks an unknown value and carries the TypeScript
// type of a value that passed, so the record types and their validation cannot drift apart.

export type IssueCode =
  | "invalid_type"
  | "invalid_value"
  | "missing_field"
  | "unknown_field"
  | "unknown_kind"
  | "unsupported_schema_version"
  | "constraint";

export interface Issue {
  /** Location of the problem, such as `calls[0].origin`. Empty for the record itself. */
  readonly path: string;
  readonly code: IssueCode;
  readonly message: string;
}

export interface Schema<T> {
  readonly check: (value: unknown, path: string, issues: Issue[]) => void;
  /** Phantom marker carrying the validated type. Never set at runtime. */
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
type RequiredKeys<S extends Shape> = Exclude<keyof S, OptionalKeys<S>>;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
type ObjectOf<S extends Shape> = Simplify<
  { [K in RequiredKeys<S>]: Infer<S[K]> } & { [K in OptionalKeys<S>]?: Infer<S[K]> }
>;

export function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  return path === "" ? key : `${path}.${key}`;
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function fail(issues: Issue[], path: string, code: IssueCode, message: string): void {
  issues.push({ path, code, message });
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export const str = (): Schema<string> => ({
  check(value, path, issues) {
    if (typeof value !== "string")
      fail(issues, path, "invalid_type", `expected a string, got ${describe(value)}`);
    else if (value.trim() === "") fail(issues, path, "invalid_value", "expected a non-blank string");
  },
});

export const bool = (): Schema<boolean> => ({
  check(value, path, issues) {
    if (typeof value !== "boolean")
      fail(issues, path, "invalid_type", `expected a boolean, got ${describe(value)}`);
  },
});

export const num = (): Schema<number> => ({
  check(value, path, issues) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      fail(issues, path, "invalid_type", `expected a finite number, got ${describe(value)}`);
    }
  },
});

export const int = (min = 0): Schema<number> => ({
  check(value, path, issues) {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      fail(issues, path, "invalid_type", `expected an integer, got ${describe(value)}`);
    } else if (value < min) {
      fail(issues, path, "invalid_value", `expected an integer of at least ${min}, got ${value}`);
    }
  },
});

export const literal = <const L extends string | number | boolean>(expected: L): Schema<L> => ({
  check(value, path, issues) {
    if (value !== expected) fail(issues, path, "invalid_value", `expected ${JSON.stringify(expected)}`);
  },
});

export const oneOf = <const V extends string>(allowed: readonly V[]): Schema<V> => ({
  check(value, path, issues) {
    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
      fail(
        issues,
        path,
        "invalid_value",
        `expected one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}`,
      );
    }
  },
});

/** A string matching a pattern, with a human description for the failure message. */
export const pattern = <T extends string = string>(re: RegExp, what: string): Schema<T> => ({
  check(value, path, issues) {
    if (typeof value !== "string")
      fail(issues, path, "invalid_type", `expected a string, got ${describe(value)}`);
    else if (!re.test(value)) fail(issues, path, "invalid_value", `expected ${what}`);
  },
});

export const arr = <T>(item: Schema<T>): Schema<T[]> => ({
  check(value, path, issues) {
    if (!Array.isArray(value)) {
      fail(issues, path, "invalid_type", `expected an array, got ${describe(value)}`);
      return;
    }
    value.forEach((entry, index) => {
      item.check(entry, join(path, index), issues);
    });
  },
});

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const json = (): Schema<Json> => ({
  check(value, path, issues) {
    const visit = (v: unknown, at: string): void => {
      if (v === null || typeof v === "string" || typeof v === "boolean") return;
      if (typeof v === "number") {
        if (!Number.isFinite(v)) fail(issues, at, "invalid_value", "JSON numbers must be finite");
        return;
      }
      if (Array.isArray(v)) {
        v.forEach((entry, index) => {
          visit(entry, join(at, index));
        });
        return;
      }
      if (isPlainObject(v)) {
        for (const [k, entry] of Object.entries(v)) visit(entry, join(at, k));
        return;
      }
      fail(issues, at, "invalid_type", `expected a JSON value, got ${describe(v)}`);
    };
    visit(value, path);
  },
});

export const optional = <T>(inner: Schema<T>): OptionalSchema<T> => ({
  optional: true,
  check: inner.check,
});

/** An object with exactly the declared fields; unknown fields are rejected. */
export const obj = <S extends Shape>(shape: S): Schema<ObjectOf<S>> => ({
  check(value, path, issues) {
    if (!isPlainObject(value)) {
      fail(issues, path, "invalid_type", `expected an object, got ${describe(value)}`);
      return;
    }
    for (const [key, schema] of Object.entries(shape)) {
      const isOptional = (schema as Partial<OptionalSchema<unknown>>).optional === true;
      // An optional member whose value is `undefined` is absent, as it is when the record is written out.
      const present = Object.hasOwn(value, key) && !(isOptional && value[key] === undefined);
      if (!present) {
        if (!isOptional) fail(issues, join(path, key), "missing_field", "required field is missing");
        continue;
      }
      schema.check(value[key], join(path, key), issues);
    }
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(shape, key)) fail(issues, join(path, key), "unknown_field", "unknown field");
    }
  },
});

type VariantsOf<D extends string, V extends Record<string, Schema<unknown>>> = {
  [K in keyof V]: Infer<V[K]> & Record<D, K>;
}[keyof V];

/** A tagged union: the `tag` field selects which variant schema applies. */
export const variants = <D extends string, V extends Record<string, Schema<unknown>>>(
  tag: D,
  options: V,
): Schema<VariantsOf<D, V>> => ({
  check(value, path, issues) {
    if (!isPlainObject(value)) {
      fail(issues, path, "invalid_type", `expected an object, got ${describe(value)}`);
      return;
    }
    const selected = value[tag];
    const names = Object.keys(options);
    if (typeof selected !== "string" || !Object.hasOwn(options, selected)) {
      fail(
        issues,
        join(path, tag),
        Object.hasOwn(value, tag) ? "invalid_value" : "missing_field",
        `expected ${tag} to be one of ${names.map((n) => JSON.stringify(n)).join(", ")}`,
      );
      return;
    }
    options[selected]?.check(value, path, issues);
  },
});

/** Adds cross-field rules that run only when the value is structurally valid. Rule paths are relative to the value. */
export const refine = <T>(
  inner: Schema<T>,
  rule: (value: T, report: (at: string, message: string) => void) => void,
): Schema<T> => ({
  check(value, path, issues) {
    const before = issues.length;
    inner.check(value, path, issues);
    if (issues.length !== before) return;
    rule(value as T, (at, message) => {
      fail(issues, at === "" ? path : at.startsWith("[") ? path + at : join(path, at), "constraint", message);
    });
  },
});
