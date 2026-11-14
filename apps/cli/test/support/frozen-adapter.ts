import { referenceAdapter } from "@assay/testing";

// An adapter written as a frozen object, the way a project that wants no one to change it writes one:
// every own property is non-configurable and non-writable.
export function createAdapter() {
  return Object.freeze({
    ...referenceAdapter,
    name: "frozen-object",
    capabilities: Object.freeze({ ...referenceAdapter.capabilities }),
  });
}
