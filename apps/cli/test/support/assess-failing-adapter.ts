import { referenceAdapter } from "@assay/testing";

// The reference adapter whose assess breaks in the way the configuration's options say, the way a
// faulty adapter does: it throws, it returns records that are not a new assessment, or it offers no assess at all.
export function createAdapter(options: { readonly fault: "throws" | "invalid" | "not-offered" }) {
  if (options.fault === "not-offered") {
    const { assess: _assess, run: _run, ...rest } = referenceAdapter;
    return {
      ...rest,
      capabilities: { ...rest.capabilities, operations: { import: { canSpend: false as const } } },
    };
  }
  return {
    ...referenceAdapter,
    async assess(request: Parameters<NonNullable<typeof referenceAdapter.assess>>[0]) {
      if (options.fault === "throws") throw new Error("the scorer crashed");
      const output = await (referenceAdapter.assess as NonNullable<typeof referenceAdapter.assess>)(request);
      return { ...output, records: output.records.filter((r) => r.kind !== "assessment") };
    },
  };
}
