import { alterSource, writeUnsupportedVersionRun } from "./build";
import type { ConformanceFixtures } from "../checks";
import { reviewedRun } from "./cases";

/** The conformance fixtures for the reference adapter: a reviewed run, an unsupported version, an alteration, the scorer to rescore with, and a small invented run to delegate. */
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
  assess: { evaluator: { id: "gates", revision: "4" } },
  run: { suite: "answers", options: { arms: ["A0-base"], scenarios: 2, repetitions: 1 } },
};
