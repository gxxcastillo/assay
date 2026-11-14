import { describe, expect, test } from "bun:test";
import type { Adapter } from "@assay/adapter-contract";
import { checkAdapter, checkNamesFor } from "./checks";
import type { ConformanceFixtures } from "./checks";

export { ASSESS_CHECK_NAMES, CHECK_NAMES, RUN_CHECK_NAMES, checkAdapter, checkNamesFor } from "./checks";
export type { CheckName, CheckResult, ConformanceFixtures, ConformanceSource } from "./checks";

/**
 * The conformance suite every adapter must pass. Call it once at the top level of a test file in the
 * adapter's own repository; it registers one `bun:test` test per check.
 *
 * ```ts
 * import { registerConformance } from "@assay/testing/conformance";
 * import { adapter } from "../src/adapter";
 * import { writeMyRun, writeMyRunWithNewVersion, tamper } from "./fixtures";
 *
 * registerConformance(adapter, {
 *   // Write a valid source under `directory` and say which runs and observations it holds.
 *   valid: (directory) => {
 *     const run = writeMyRun(directory);
 *     return { location: run.path, runs: [run.key], observations: run.observationKeys };
 *   },
 *   // Write a source that states a version the adapter does not read.
 *   unsupportedVersion: (directory) => writeMyRunWithNewVersion(directory).path,
 *   // Optional: change a source so its content differs but its identities do not.
 *   alter: (location) => tamper(location),
 * });
 * ```
 *
 * The checks: the adapter declares a compatible contract and capabilities; it emits valid records;
 * it preserves the source's identities; its records stay within what it declares; it refuses unknown
 * source versions; importing again is a no-op against a real temp-dir store; the same source read
 * from two locations is one execution; it emits the same records every time; and, when `alter` is
 * given, an altered copy is kept as a conflict. An adapter that declares `assess` also gets the assess
 * checks (supply `assess` in the fixtures to say which scorer to ask for): its records are accepted by the
 * store, equal input gives equal records, it never mutates the evidence it is given, it does not score
 * bytes that changed after verification, it emits a new assessment with its own evaluator identity, and
 * its usage matches the `canSpend` it declares. An adapter that declares `run` also gets the run checks
 * (supply `run` in the fixtures: a suite and options for a small mock run): its declaration is
 * consistent, a mock run completes with no live call and its files import as a direct import would
 * (a second import, and an import of a copy, change nothing), a live request is refused by the dispatch
 * gate unless it is authorized, capped, and supported (no check makes a live request of the adapter), and a
 * replay with nothing to replay from is refused. An import-only adapter has exactly the checks above.
 * Fixtures must be invented data, never real evidence.
 */
export function registerConformance(
  adapter: Adapter,
  fixtures: ConformanceFixtures,
  options: { readonly project?: string } = {},
): void {
  describe(`adapter conformance: ${adapter.name}`, () => {
    for (const name of checkNamesFor(adapter)) {
      const applies = name !== "keeps an altered copy as a conflict" || fixtures.alter !== undefined;
      (applies ? test : test.skip)(name, async () => {
        const [result] = await checkAdapter(adapter, fixtures, { ...options, only: [name] });
        expect(result?.problems).toEqual([]);
      });
    }
  });
}
