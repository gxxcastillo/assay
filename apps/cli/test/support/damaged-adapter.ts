import { referenceAdapter } from "@assay/testing";

// An adapter whose import yields a batch with one bad record in the middle (when `damage` is set), the
// way a faulty adapter or a source torn part-way would. The CLI must leave nothing behind, and a later
// import of the same source without the damage must go through cleanly.
export function createAdapter(options: { readonly damage?: boolean }) {
  return {
    ...referenceAdapter,
    async import(request: Parameters<typeof referenceAdapter.import>[0]) {
      const output = await referenceAdapter.import(request);
      if (options.damage !== true) return output;
      const middle = Math.floor(output.records.length / 2);
      return {
        ...output,
        records: output.records.map((record, index) =>
          index === middle ? { ...record, schemaVersion: 99 } : record,
        ) as typeof output.records,
      };
    },
  };
}
