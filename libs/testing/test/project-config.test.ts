import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { validateProjectConfig } from "@assay/adapter-contract";
import { openStore } from "@assay/store";
import { useWorkspace } from "../src/workspace";

// The configuration validator and the store both take the project-id rule from @assay/records. This
// keeps them agreeing, whatever either is changed to import.

const workspace = useWorkspace();
const configFor = (project: string) => ({
  version: 1,
  project,
  adapter: { module: "./adapter.ts" },
  sources: [],
});

describe("project ids", () => {
  const accepted = ["demo", "a", "Demo-1.x_y", "a".repeat(64)];
  const refused = ["", ".hidden", "../escape", "has space", "a/b", "a".repeat(65)];

  for (const project of accepted) {
    test(`${JSON.stringify(project.length > 20 ? `${project.slice(0, 8)}...` : project)} names a store and passes the configuration check`, () => {
      expect(validateProjectConfig(configFor(project)).ok).toBe(true);
      const store = openStore({ project, path: join(workspace.directory(), "store.sqlite") });
      expect(store.project).toBe(project);
      store.close();
    });
  }

  for (const project of refused) {
    test(`${JSON.stringify(project.length > 20 ? `${project.slice(0, 8)}...` : project)} is refused by both`, () => {
      expect(validateProjectConfig(configFor(project)).ok).toBe(false);
      expect(() => openStore({ project, path: join(workspace.directory(), "store.sqlite") })).toThrow();
    });
  }
});
