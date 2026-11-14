import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { defineAdapter, parseProjectConfig } from "@assay/adapter-contract";
import type { Adapter, ProjectConfig } from "@assay/adapter-contract";
import { resolveStorePath } from "@assay/store";
import { CliError, EXIT } from "./errors";
import type { Io } from "./io";

// Finding the project: which configuration file, which adapter module, which store.

export const CONFIG_FILE_NAME = "assay.config.json";

export interface Project {
  /** Absolute path of the configuration file. */
  readonly configPath: string;
  /** The directory relative paths in the configuration are resolved against. */
  readonly configDir: string;
  readonly config: ProjectConfig;
}

/**
 * Finds and reads the project configuration. In order: the `--config` flag, the `ASSAY_CONFIG`
 * environment variable, then `assay.config.json` in the current directory or the nearest parent that
 * has one. Relative paths from the flag or variable are relative to the current directory.
 */
export function loadProject(io: Io, configFlag: string | undefined): Project {
  const explicit = configFlag ?? nonEmpty(io.env.ASSAY_CONFIG);
  let configPath: string;
  if (explicit !== undefined) {
    configPath = resolve(io.cwd, explicit);
    if (!existsSync(configPath)) {
      throw new CliError(
        EXIT.config,
        `the project configuration ${configPath} does not exist`,
        configFlag === undefined ? "it was named by ASSAY_CONFIG" : "it was named by --config",
      );
    }
  } else {
    const found = discover(io.cwd);
    if (found === undefined) {
      throw new CliError(
        EXIT.config,
        `no project configuration found: there is no ${CONFIG_FILE_NAME} in ${io.cwd} or any parent directory`,
        `create ${CONFIG_FILE_NAME} (see docs/configuration.md), or point to one with --config or ASSAY_CONFIG`,
      );
    }
    configPath = found;
  }

  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    throw new CliError(
      EXIT.config,
      `cannot read the project configuration ${configPath}: ${messageOf(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CliError(EXIT.config, `${configPath} is not valid JSON: ${messageOf(error)}`);
  }
  try {
    return { configPath, configDir: dirname(configPath), config: parseProjectConfig(parsed) };
  } catch (error) {
    throw new CliError(EXIT.config, `${configPath}: ${messageOf(error)}`);
  }
}

function discover(start: string): string | undefined {
  let directory = resolve(start);
  for (;;) {
    const candidate = join(directory, CONFIG_FILE_NAME);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * Where the project's store is: the `--store` flag, the `ASSAY_STORE` environment variable, or the
 * private per-user default from `resolveStorePath`.
 */
export function storePathFor(io: Io, project: Project, storeFlag: string | undefined): string {
  const explicit = storeFlag ?? nonEmpty(io.env.ASSAY_STORE);
  if (explicit !== undefined) return resolve(io.cwd, explicit);
  return resolveStorePath({ project: project.config.project, env: io.env });
}

/**
 * Loads the adapter module the configuration names and checks it against the adapter contract.
 *
 * `adapter.module` is a path (relative paths are relative to the configuration file) or a package name
 * (resolved from the configuration file's directory). The adapter is the module's export named by
 * `adapter.export`, or its default export. When that export is a function it is a factory: it is
 * called with `adapter.options` (an empty object when there are none) and may return the adapter or a
 * promise of it. The result goes through `defineAdapter`, which refuses an incompatible contract
 * version or a malformed declaration. Assay ships no adapter of its own.
 */
export async function loadAdapter(project: Project): Promise<Adapter> {
  const { module: specifier, export: exportName = "default", options } = project.config.adapter;
  let path: string;
  try {
    if (isAbsolute(specifier) || specifier.startsWith(".")) {
      path = resolve(project.configDir, specifier);
      if (!existsSync(path)) throw new Error(`no file at ${path}`);
    } else {
      path = Bun.resolveSync(specifier, project.configDir);
    }
  } catch (error) {
    throw new CliError(
      EXIT.adapter,
      `cannot find the adapter module ${JSON.stringify(specifier)} named in ${project.configPath}: ${messageOf(error)}`,
    );
  }
  let loaded: Record<string, unknown>;
  try {
    loaded = (await import(path)) as Record<string, unknown>;
  } catch (error) {
    throw new CliError(
      EXIT.adapter,
      `cannot load the adapter module ${path}: ${messageOf(error)}`,
      undefined,
      {
        cause: error,
      },
    );
  }
  const exported = loaded[exportName];
  if (exported === undefined) {
    throw new CliError(
      EXIT.adapter,
      `the adapter module ${path} has no export named ${JSON.stringify(exportName)}`,
      'set "adapter.export" in the configuration, or export the adapter as the default',
    );
  }
  let candidate: unknown;
  try {
    candidate = typeof exported === "function" ? await exported(options ?? {}) : exported;
  } catch (error) {
    throw new CliError(
      EXIT.adapter,
      `the adapter factory exported as ${JSON.stringify(exportName)} by ${path} failed: ${messageOf(error)}`,
      undefined,
      { cause: error },
    );
  }
  if (typeof candidate !== "object" || candidate === null) {
    throw new CliError(EXIT.adapter, `the export ${JSON.stringify(exportName)} of ${path} is not an adapter`);
  }
  // IncompatibleContractError and InvalidAdapterError propagate; the caller maps them to an exit code.
  return defineAdapter(candidate as Adapter);
}

/**
 * Turns the `import` argument into a location: a configured source name (its location, relative to
 * the configuration file), or otherwise a path relative to the current directory.
 */
export function sourceLocation(io: Io, project: Project, argument: string): string {
  const named = project.config.sources.find((source) => source.name === argument);
  const location =
    named === undefined ? resolve(io.cwd, argument) : resolve(project.configDir, named.location);
  if (!existsSync(location)) {
    throw new CliError(
      EXIT.notFound,
      named === undefined
        ? `${JSON.stringify(argument)} is neither a configured source name nor an existing path (looked for ${location})`
        : `the source ${JSON.stringify(argument)} points to ${location}, which does not exist`,
      named === undefined
        ? `configured sources: ${project.config.sources.map((s) => s.name).join(", ") || "(none)"}`
        : undefined,
    );
  }
  return location;
}

/**
 * Turns a `--replay-from` argument into a location for the adapter: a configured source name (its
 * location, relative to the configuration file), an existing path (relative to the current
 * directory), or otherwise the text unchanged, because the adapter's locations are its own to
 * understand (a run id, a URL) and this is not the place to refuse one. An adapter that cannot read
 * it refuses it, before anything is run.
 */
export function runLocation(io: Io, project: Project, argument: string): string {
  const named = project.config.sources.find((source) => source.name === argument);
  if (named !== undefined) return resolve(project.configDir, named.location);
  const path = resolve(io.cwd, argument);
  return existsSync(path) ? path : argument;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value;

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
