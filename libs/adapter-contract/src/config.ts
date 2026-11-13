import { PROJECT_ID_RULE, isProjectId } from "@assay/records";
import type { Json } from "@assay/records";

// The project configuration: the file that tells Assay which project it is working on, which adapter
// module to import, and where that project's sources are. The configuration lives in the consuming
// repository, as does the adapter module it names; Assay ships no project code. This file defines the
// shape and a validator. Loading the module is the caller's job.

export const CONFIG_VERSION = 1;

export interface AdapterModuleReference {
  /**
   * The module to import: a package name or a path. A relative path is meant relative to the
   * configuration file; resolving it is the loader's job.
   */
  readonly module: string;
  /** The export that holds the adapter. Defaults to the module's default export. */
  readonly export?: string;
  /** Free-form options the adapter module may read. Must be plain JSON. */
  readonly options?: { readonly [key: string]: Json };
}

export interface SourceLocation {
  /** A short name to refer to this location by. Unique within the configuration. */
  readonly name: string;
  /** Where sources of this kind live: a directory of runs, or one run. Relative paths are relative to the configuration file. */
  readonly location: string;
}

export interface ProjectConfig {
  readonly version: typeof CONFIG_VERSION;
  /** The project's id; it names the project's store, so it must be usable as a directory name. */
  readonly project: string;
  readonly adapter: AdapterModuleReference;
  readonly sources: readonly SourceLocation[];
}

export interface ConfigProblem {
  /** Where in the configuration, such as `sources[1].name`. Empty for the whole value. */
  readonly path: string;
  readonly message: string;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: ProjectConfig }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isJson = (value: unknown): boolean => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  return isObject(value) && Object.values(value).every(isJson);
};

/** Checks an unknown value (typically parsed JSON) against the configuration shape, reporting every problem. */
export function validateProjectConfig(input: unknown): ConfigResult {
  const problems: ConfigProblem[] = [];
  const problem = (path: string, message: string): void => {
    problems.push({ path, message });
  };
  const unknownFields = (value: Record<string, unknown>, allowed: readonly string[], path: string): void => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) problem(path === "" ? key : `${path}.${key}`, "unknown field");
    }
  };

  if (!isObject(input)) {
    return { ok: false, problems: [{ path: "", message: "the configuration must be a JSON object" }] };
  }
  unknownFields(input, ["version", "project", "adapter", "sources"], "");

  if (input.version !== CONFIG_VERSION) {
    problem("version", `must be ${CONFIG_VERSION}; this build reads configuration version ${CONFIG_VERSION}`);
  }
  if (!isProjectId(input.project)) problem("project", `must be a project id: ${PROJECT_ID_RULE}`);

  const adapter = input.adapter;
  if (!isObject(adapter)) {
    problem("adapter", "must be an object naming the adapter module");
  } else {
    unknownFields(adapter, ["module", "export", "options"], "adapter");
    if (typeof adapter.module !== "string" || adapter.module.trim() === "") {
      problem("adapter.module", "must name the module to import");
    }
    if (
      adapter.export !== undefined &&
      (typeof adapter.export !== "string" || adapter.export.trim() === "")
    ) {
      problem("adapter.export", "must be a non-blank export name");
    }
    if (adapter.options !== undefined && (!isObject(adapter.options) || !isJson(adapter.options))) {
      problem("adapter.options", "must be a JSON object");
    }
  }

  if (!Array.isArray(input.sources)) {
    problem("sources", "must be a list of source locations (it may be empty)");
  } else {
    const names = new Set<string>();
    input.sources.forEach((entry: unknown, index) => {
      const at = `sources[${index}]`;
      if (!isObject(entry)) {
        problem(at, "must be an object with a name and a location");
        return;
      }
      unknownFields(entry, ["name", "location"], at);
      if (typeof entry.name !== "string" || entry.name.trim() === "") {
        problem(`${at}.name`, "must be a non-blank name");
      } else if (names.has(entry.name)) {
        problem(`${at}.name`, `${JSON.stringify(entry.name)} is used more than once`);
      } else {
        names.add(entry.name);
      }
      if (typeof entry.location !== "string" || entry.location.trim() === "") {
        problem(`${at}.location`, "must be a non-blank path");
      }
    });
  }

  return problems.length === 0
    ? { ok: true, config: input as unknown as ProjectConfig }
    : { ok: false, problems };
}

/** The configuration was refused. */
export class ProjectConfigError extends Error {
  readonly problems: readonly ConfigProblem[];

  constructor(problems: readonly ConfigProblem[]) {
    const shown = problems
      .slice(0, 5)
      .map((p) => `${p.path === "" ? "(configuration)" : p.path}: ${p.message}`)
      .join("; ");
    super(
      `invalid project configuration: ${shown}${problems.length > 5 ? `; and ${problems.length - 5} more` : ""}`,
    );
    this.name = "ProjectConfigError";
    this.problems = problems;
  }
}

/** Like `validateProjectConfig`, but returns the configuration or throws a `ProjectConfigError`. */
export function parseProjectConfig(input: unknown): ProjectConfig {
  const result = validateProjectConfig(input);
  if (!result.ok) throw new ProjectConfigError(result.problems);
  return result.config;
}
