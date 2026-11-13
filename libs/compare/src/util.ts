import { canonicalJson } from "@assay/records";
import type { Json } from "@assay/records";

/** Orders text by code unit, so an order never depends on the locale. */
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Whether two JSON-compatible values are the same value, however their keys were ordered. */
export const same = (a: unknown, b: unknown): boolean =>
  canonicalJson(a as Json) === canonicalJson(b as Json);
