import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter } from "@assay/adapter-contract";
import { useWorkspace } from "@assay/testing/workspace";

// A scratch project for each test: its own home and data directories (so nothing here can reach a
// real store), a directory for native runs, and a way to write a configuration file. Everything is
// invented and removed after the test.

export const PROJECT = "demo";

export function useScratch() {
  const workspace = useWorkspace(PROJECT);
  return {
    workspace,
    create() {
      const dir = workspace.directory();
      const home = join(dir, "home");
      const xdg = join(dir, "xdg");
      const runs = join(dir, "runs");
      for (const path of [home, runs]) mkdirSync(path, { recursive: true });
      return {
        dir,
        runs,
        /** The environment the recording sees: nothing but a private home and data directory. */
        env: { HOME: home, XDG_DATA_HOME: xdg } as Record<string, string | undefined>,
        /** Where the store lands when nothing names it. */
        defaultStore: (project = PROJECT): string => join(xdg, "assay", "projects", project, "store.sqlite"),
        /** Writes a project configuration naming `project` (and an adapter module that does not exist). */
        writeConfig(directory: string, project: string = PROJECT, name = "assay.config.json"): string {
          mkdirSync(directory, { recursive: true });
          const path = join(directory, name);
          writeFileSync(
            path,
            JSON.stringify({ version: 1, project, adapter: { module: "./never-loaded.ts" }, sources: [] }),
          );
          return path;
        },
      };
    },
  };
}

/** The reference adapter with its `import` result rewritten, for a source the reference format cannot express. */
export function withImport(
  adapter: Adapter,
  change: (output: Awaited<ReturnType<Adapter["import"]>>) => unknown,
): Adapter {
  return {
    ...adapter,
    import: async (request) =>
      change(await adapter.import(request)) as Awaited<ReturnType<Adapter["import"]>>,
  };
}
