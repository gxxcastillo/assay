import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isAssessRefused } from "@assay/adapter-contract";
import type { Adapter, EvaluatorReference } from "@assay/adapter-contract";
import type { Json } from "@assay/records";
import { CliError, EXIT } from "./errors";
import type { Io } from "./io";
import { messageOf } from "./project";

// Reading the options of `assay rescore` into what the library asks for, and keeping an adapter's own
// faults apart from the refusals Assay reports. Nothing here decides anything about the evidence.

/**
 * `--evaluator <id>` or `<id>@<revision>`; without a revision the adapter's current one is meant.
 *
 * The revision separator is the last `@`, unless that `@` opens the id (a scoped id such as
 * `@acme/judge`, whose `@` belongs to the scope) or is followed by a `/` (it is inside the id). So
 * `@acme/judge` has no revision, `@acme/judge@3` has revision 3, and `judge@3` has revision 3. An id that
 * starts with `@` must be of the form `@scope/name`.
 */
export function parseEvaluator(text: string): EvaluatorReference {
  const given = text.trim();
  const at = given.lastIndexOf("@");
  const separates = at > 0 && !given.slice(at + 1).includes("/");
  const id = (separates ? given.slice(0, at) : given).trim();
  const revision = separates ? given.slice(at + 1).trim() : undefined;
  const scopedOk = !id.startsWith("@") || /^@[^/@]+\/[^/]+/.test(id);
  if (id === "" || revision === "" || !scopedOk) {
    throw new CliError(
      EXIT.usage,
      `--evaluator ${JSON.stringify(text)} is not an evaluator: write <id>, <id>@<revision>, @<scope>/<name> or @<scope>/<name>@<revision>`,
    );
  }
  return revision === undefined ? { id } : { id, revision };
}

/** `--settings <json>` or `--settings @<file>` (relative to the current directory): a JSON object. `flag` names the option in messages. */
export function parseSettings(io: Io, text: string | undefined, flag = "--settings"): Json {
  if (text === undefined) return {};
  let source = text;
  if (text.startsWith("@")) {
    const path = resolve(io.cwd, text.slice(1));
    try {
      source = readFileSync(path, "utf8");
    } catch (error) {
      throw new CliError(EXIT.usage, `${flag} cannot read ${path}: ${messageOf(error)}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new CliError(
      EXIT.usage,
      `${flag} is not valid JSON${text.startsWith("@") ? ` (in ${text.slice(1)})` : ""}: ${messageOf(error)}`,
      "give a JSON object, or @<file> to read one",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError(EXIT.usage, `${flag} must be a JSON object`);
  }
  return parsed as Json;
}

/** `--authorize-spend` and `--spend-cap`: spend is authorized only when asked for, and a cap alone authorizes nothing. */
export function parseSpend(
  authorize: boolean,
  cap: string | undefined,
): { readonly authorized: boolean; readonly capUsd?: number } | undefined {
  if (cap !== undefined && !authorize) {
    throw new CliError(
      EXIT.usage,
      "--spend-cap does nothing without --authorize-spend, and a cap does not authorize spending",
      "pass both only if you mean to spend money",
    );
  }
  if (!authorize) return undefined;
  if (cap === undefined) return { authorized: true };
  if (!/^[0-9]+(\.[0-9]+)?$/.test(cap.trim())) {
    throw new CliError(
      EXIT.usage,
      `--spend-cap takes an amount in USD such as 2 or 0.50, not ${JSON.stringify(cap)}`,
    );
  }
  return { authorized: true, capUsd: Number(cap) };
}

/** `--spend-cap <amount>` of `run`: an amount in USD. Whether it is acceptable (above zero) is the library's to judge. */
export function parseCap(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  if (!/^[0-9]+(\.[0-9]+)?$/.test(text.trim())) {
    throw new CliError(
      EXIT.usage,
      `--spend-cap takes an amount in USD such as 2 or 0.50, not ${JSON.stringify(text)}`,
    );
  }
  return Number(text);
}

/**
 * The adapter, with a failure inside its `assess` reported as the adapter's fault (exit 4). Its own
 * refusal, and an output that changed after Assay verified it, keep their meaning.
 */
export function guardAssess(adapter: Adapter): Adapter {
  const assess = adapter.assess;
  if (assess === undefined) return adapter;
  const guarded = async (request: Parameters<typeof assess>[0]) => {
    try {
      return await assess.call(adapter, request);
    } catch (error) {
      if (isAssessRefused(error) || (error instanceof Error && error.name === "ArtifactReadError"))
        throw error;
      throw new CliError(
        EXIT.adapter,
        `the adapter ${JSON.stringify(adapter.name)} failed while assessing: ${messageOf(error)}`,
        "nothing was stored; this is a fault in the adapter's assess",
        { cause: error },
      );
    }
  };
  // Everything but `assess` is the adapter's own, read from the adapter itself: a class's methods and
  // getters (and the private fields they use) still run against the adapter, which a copy of its own
  // fields would lose. The proxy stands over an empty object of its own rather than over the adapter,
  // so a frozen adapter (whose properties may not be reported as anything but what they are) works.
  return new Proxy({} as Adapter, {
    get(_, property) {
      if (property === "assess") return guarded;
      const value: unknown = Reflect.get(adapter, property, adapter);
      return typeof value === "function" ? value.bind(adapter) : value;
    },
    has: (_, property) => Reflect.has(adapter, property),
    ownKeys: () => Reflect.ownKeys(adapter),
    getPrototypeOf: () => Reflect.getPrototypeOf(adapter),
    getOwnPropertyDescriptor(_, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(adapter, property);
      // A proxy may only report a property its own target lacks as configurable.
      return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
    },
  });
}
