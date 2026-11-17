import { existsSync, readFileSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseProjectConfig } from "@assay/adapter-contract";
import { isProjectId, PROJECT_ID_RULE } from "@assay/records";
import { resolveStorePath } from "@assay/store";
import type { Environment } from "@assay/store";

// Which project and which store file a recording goes to, decided the way the CLI decides them:
// the project id comes from the project's configuration file, and nothing else in it is used.

const CONFIG_FILE_NAME = "assay.config.json";

/** The project's configuration could not be found, read or understood, so there is no project id. */
export class RecordingConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RecordingConfigError";
  }
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The nearest `assay.config.json` in `start` or a parent directory. A candidate that is not there (or
 * whose parent is not a directory) is skipped; one that cannot be examined for any other reason (no
 * permission) is a `RecordingConfigError` naming it, because skipping it could pick another project's file.
 */
function discover(start: string): string | undefined {
  let directory = resolve(start);
  for (;;) {
    const candidate = join(directory, CONFIG_FILE_NAME);
    let found: Stats | undefined;
    try {
      found = statSync(candidate);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new RecordingConfigError(
          `cannot look for the project configuration ${candidate}: ${messageOf(error)}`,
          { cause: error },
        );
      }
    }
    if (found?.isFile()) return candidate;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * The project id of the configuration found as `assay.config.json` is: the `config` option, then
 * `ASSAY_CONFIG`, then the current directory or the nearest parent that has one. Relative paths are
 * relative to `cwd`. The configuration is validated as a whole, but the adapter module it names is
 * never loaded.
 */
export function projectIdFromConfig(options: {
  readonly config: string | undefined;
  readonly env: Environment;
  readonly cwd: string;
}): string {
  const explicit = nonEmpty(options.config) ?? nonEmpty(options.env.ASSAY_CONFIG);
  let path: string;
  if (explicit !== undefined) {
    path = resolve(options.cwd, explicit);
    if (!existsSync(path)) {
      throw new RecordingConfigError(
        `the project configuration ${path} does not exist (it was named by ${nonEmpty(options.config) === undefined ? "ASSAY_CONFIG" : "the config option"})`,
      );
    }
  } else {
    const found = discover(options.cwd);
    if (found === undefined) {
      throw new RecordingConfigError(
        `no project configuration found: there is no ${CONFIG_FILE_NAME} in ${options.cwd} or any parent directory`,
      );
    }
    path = found;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RecordingConfigError(`cannot read the project configuration ${path}: ${messageOf(error)}`, {
      cause: error,
    });
  }
  try {
    return parseProjectConfig(parsed).project;
  } catch (error) {
    throw new RecordingConfigError(`${path}: ${messageOf(error)}`, { cause: error });
  }
}

/** The store file: the `store` option, then `ASSAY_STORE`, then the project's private per-user default. Nothing is created. */
export function storePathFor(options: {
  readonly project: string;
  readonly store: string | undefined;
  readonly env: Environment;
  readonly cwd: string;
}): string {
  const explicit = nonEmpty(options.store) ?? nonEmpty(options.env.ASSAY_STORE);
  if (explicit !== undefined) return resolve(options.cwd, explicit);
  return resolveStorePath({ project: options.project, env: options.env });
}

/** Whether `ASSAY_STORE` names a store, as the store path above reads it. */
export const storeNamed = (env: Environment): boolean => nonEmpty(env.ASSAY_STORE) !== undefined;

/** A project id given directly is held to the rule a configuration's is: it names the store's directory. */
export function checkedProjectId(project: string): string {
  if (!isProjectId(project)) {
    throw new RecordingConfigError(
      `the project id ${JSON.stringify(project)} is not valid: use ${PROJECT_ID_RULE}`,
    );
  }
  return project;
}
