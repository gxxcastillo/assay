import { alterSource, writeUnsupportedVersionRun } from "./build";
import type { ConformanceFixtures } from "../checks";
import { reviewedRun } from "./cases";

/** The conformance fixtures for the reference adapter: a reviewed run, an unsupported version, an alteration. */
export const referenceFixtures: ConformanceFixtures = {
  valid(directory) {
    const built = reviewedRun(directory);
    return {
      location: built.location,
      runs: [{ scheme: "native", runId: built.runId }],
      observations: built.trials.map((t) => t.observation),
    };
  },
  unsupportedVersion: (directory) => writeUnsupportedVersionRun(directory),
  alter: alterSource,
};
