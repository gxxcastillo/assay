import { appendFileSync } from "node:fs";
import { referenceAdapter } from "@assay/testing";

// The reference adapter whose assess leaves one line in the file the configuration's options name each
// time it is called, so a test can show the scorer did or did not run.
export function createAdapter(options: { readonly log: string }) {
  return {
    ...referenceAdapter,
    async assess(request: Parameters<NonNullable<typeof referenceAdapter.assess>>[0]) {
      appendFileSync(options.log, "assess\n");
      return (referenceAdapter.assess as NonNullable<typeof referenceAdapter.assess>)(request);
    },
  };
}
