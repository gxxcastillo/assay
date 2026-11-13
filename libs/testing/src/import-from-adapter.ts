import { defineAdapter } from "@assay/adapter-contract";
import type { Adapter, ImportRequest } from "@assay/adapter-contract";
import type { ImportReport, Store } from "@assay/store";

/**
 * Reads a source through an adapter and imports the records it yields into a store, the way the CLI's
 * `import` does. The adapter never sees the store; the store validates what the adapter yields and
 * writes it as one atomic import. Throws whatever the adapter or the store refuses with.
 */
export async function importFromAdapter(
  store: Store,
  adapter: Adapter,
  request: Pick<ImportRequest, "location"> & { readonly importedAt?: string },
): Promise<ImportReport & { readonly sourceVersion: string }> {
  defineAdapter(adapter);
  const output = await adapter.import({
    project: store.project,
    location: request.location,
    importedAt: request.importedAt ?? new Date().toISOString(),
  });
  return { ...store.importRecords(output.records), sourceVersion: output.sourceVersion };
}
