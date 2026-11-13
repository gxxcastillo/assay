import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "bun:test";
import type { Store } from "../src/index";
import { openStore } from "../src/index";

/** A fresh temp directory per test, removed afterwards, plus a way to open stores in it. */
export function useWorkspace() {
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
    const made = mkdtempSync(join(tmpdir(), "assay-store-"));
    directories.push(made);
    return made;
  };

  return {
    directory,
    /** Opens a store for project "demo" at a path inside a fresh temp directory (or the given one). */
    open(
      path = join(directory(), "store.sqlite"),
      options: Partial<Parameters<typeof openStore>[0]> = {},
    ): Store {
      const store = openStore({ project: "demo", path, ...options });
      stores.push(store);
      return store;
    },
  };
}
