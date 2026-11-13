import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "bun:test";
import { openStore } from "@assay/store";
import type { Store } from "@assay/store";

/**
 * Temp directories and real stores for a test file, removed after each test. Call it once at the top
 * level of the file.
 */
export function useWorkspace(project = "demo") {
  const directories: string[] = [];
  const stores: Store[] = [];

  afterEach(() => {
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // already closed by the test
      }
    }
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  const directory = (): string => {
    const made = mkdtempSync(join(tmpdir(), "assay-test-"));
    directories.push(made);
    return made;
  };

  return {
    /** A fresh empty directory, removed after the test. */
    directory,
    /** A real store for the project in a fresh temp directory (or at `path`), closed after the test. */
    open(path = join(directory(), "store.sqlite")): Store {
      const store = openStore({ project, path });
      stores.push(store);
      return store;
    },
  };
}
