import { referenceAdapter } from "@assay/testing";

// An adapter module that exports a factory: the CLI calls it with the configuration's options.
export function createAdapter(options: { readonly name?: string }) {
  return { ...referenceAdapter, name: options.name ?? "unnamed" };
}
