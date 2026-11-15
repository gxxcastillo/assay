import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useWorkspace } from "@assay/testing/workspace";
import type { Io } from "../../src/io";
import { main } from "../../src/main";

// Drives the CLI the way a person does: an argument list, a working directory, and an environment,
// with the output captured. Every project lives in its own temp directory with its own HOME and
// XDG_DATA_HOME, so no test reads or writes the real user's data.

export const REFERENCE_MODULE = join(import.meta.dir, "reference-adapter.ts");
export const FACTORY_MODULE = join(import.meta.dir, "factory-adapter.ts");
export const FUTURE_CONTRACT_MODULE = join(import.meta.dir, "future-contract-adapter.ts");
export const DAMAGED_MODULE = join(import.meta.dir, "damaged-adapter.ts");
export const JUDGE_MODULE = join(import.meta.dir, "judge-adapter.ts");
export const RACING_MODULE = join(import.meta.dir, "racing-adapter.ts");
export const FAILING_ASSESS_MODULE = join(import.meta.dir, "assess-failing-adapter.ts");
export const COUNTING_MODULE = join(import.meta.dir, "counting-adapter.ts");
export const CLASS_MODULE = join(import.meta.dir, "class-adapter.ts");
export const FROZEN_MODULE = join(import.meta.dir, "frozen-adapter.ts");
export const RUN_MODULE = join(import.meta.dir, "run-adapter.ts");

/** The time every import in these tests happens, so nothing in the output depends on the clock. */
export const NOW = "2030-06-01T00:00:00.000Z";

export interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The standard output parsed as JSON. */
  json<T>(): T;
}

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The interrupt and exit a command answers, in place of the real process's. */
  readonly signals?: Io["signals"];
}

export function useCli(project = "demo") {
  const workspace = useWorkspace(project);

  return {
    workspace,
    /** A project directory with a configuration naming the reference adapter. */
    create(config: Record<string, unknown> = {}) {
      const dir = workspace.directory();
      const home = join(dir, "home");
      const xdg = join(dir, "xdg");
      const runs = join(dir, "runs");
      mkdirSync(home, { recursive: true });
      mkdirSync(runs, { recursive: true });
      const configPath = join(dir, "assay.config.json");
      const env = { HOME: home, XDG_DATA_HOME: xdg };

      const writeConfig = (patch: Record<string, unknown> = {}): void => {
        writeFileSync(
          configPath,
          JSON.stringify({
            version: 1,
            project,
            adapter: { module: REFERENCE_MODULE },
            sources: [],
            ...config,
            ...patch,
          }),
        );
      };
      writeConfig();

      const cli = async (args: readonly string[], options: RunOptions = {}): Promise<Result> => {
        let stdout = "";
        let stderr = "";
        const code = await main(args, {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
          env: { ...env, ...options.env },
          cwd: options.cwd ?? dir,
          now: () => new Date(NOW),
          ...(options.signals === undefined ? {} : { signals: options.signals }),
        });
        return { code, stdout, stderr, json: <T>() => JSON.parse(stdout) as T };
      };

      return {
        dir,
        /** Another empty directory, removed after the test. */
        directory: () => workspace.directory(),
        home,
        xdg,
        runs,
        configPath,
        env,
        /** Where the store lands when nothing overrides it. */
        storePath: join(xdg, "assay", "projects", project, "store.sqlite"),
        writeConfig,
        cli,
      };
    },
  };
}

export type TestProject = ReturnType<ReturnType<typeof useCli>["create"]>;

/**
 * Output as a snapshot sees it: the project's temp directory is given a fixed name, and the digest in
 * a shortened record id is hidden, so a snapshot changes only when the wording or layout does.
 */
export const withoutPaths = (text: string, project: TestProject): string =>
  text
    .split(project.dir)
    .join("<project>")
    .replace(/sha256:[0-9a-f]{12}/g, "sha256:<id>");

/** Makes a store look like one written before deletions and opt-ins existed (schema version 1). */
export function downgradeStore(path: string): void {
  const raw = new Database(path);
  raw.run("DROP TABLE copy_deletions");
  raw.run("DROP TABLE destination_opt_ins");
  raw.run("PRAGMA user_version = 1");
  raw.close();
}

/** The schema version a store file is at, read without changing it. */
export function storeVersion(path: string): number {
  const raw = new Database(path, { readonly: true });
  try {
    return (raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    raw.close();
  }
}
