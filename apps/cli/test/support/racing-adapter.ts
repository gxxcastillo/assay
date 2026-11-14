import { appendFileSync } from "node:fs";
import { referenceAdapter } from "@assay/testing";

// The reference adapter whose assess first edits a saved output (the file named by the options), the way
// a file changing after Assay verified it and before the scorer read it would.
export function createAdapter(options: { readonly edit: string }) {
  return {
    ...referenceAdapter,
    assess(request: Parameters<NonNullable<typeof referenceAdapter.assess>>[0]) {
      appendFileSync(options.edit, "late edit\n");
      return (referenceAdapter.assess as NonNullable<typeof referenceAdapter.assess>)(request);
    },
  };
}
