import { writeFrameworkRun, writeLegacyRun } from "./build";
import type { BuiltLegacyRun, BuiltRun } from "./build";

// Named synthetic cases shaped like the evaluation sources Assay has to handle. Each writes one run
// directory under `root` and describes it. All names, ids, dates, and text are invented.

const CLEAN = { commit: "a1b2c3d", dirty: false, changedPaths: [] as string[] };

/** A live run with three arms, a signed question bank, a clean tree, call costs, and an original assessment per arm. */
export function multiArmLiveRun(root: string): BuiltRun {
  return writeFrameworkRun(root, {
    runId: "alpha-2030-03-01",
    arms: ["A0-base", "A1-terse", "A2-verbose"],
    scenarios: 5,
    repetitions: 2,
    git: CLEAN,
  });
}

/**
 * A later live run sharing arm `A0-base` with `multiArmLiveRun`, scored at another commit and
 * reviewed afterwards. In `A0-base`, review amended every trial of the first four scenarios and left
 * the fifth to carry forward; in `A3-compact` it amended every trial. Scenario `sc-02` has a changed
 * digest.
 */
export function reviewedRun(root: string): BuiltRun {
  return writeFrameworkRun(root, {
    runId: "alpha-2030-03-02",
    arms: ["A0-base", "A3-compact"],
    scenarios: 5,
    repetitions: 2,
    git: { commit: "e4f5a6b", dirty: false, changedPaths: [] },
    changedScenarios: ["sc-02"],
    reviews: [(key) => key.armId === "A3-compact" || key.scenarioId !== "sc-05"],
  });
}

/** A run reviewed in part: two of its eight trials were amended and the rest are still pending. */
export function incompleteReviewRun(root: string): BuiltRun {
  return writeFrameworkRun(root, {
    runId: "beta-2030-03-03",
    arms: ["A0-base"],
    scenarios: 4,
    repetitions: 2,
    git: CLEAN,
    reviews: [(_key, index) => index < 2],
  });
}

/** A mock run: origin mock, no spend cap, cost not billed, a dirty tree, a signed question bank. */
export function mockRun(root: string): BuiltRun {
  return writeFrameworkRun(root, {
    runId: "gamma-2030-03-04",
    mode: "mock",
    arms: ["A0-base", "A1-terse", "A2-verbose"],
    scenarios: 5,
    repetitions: 1,
    git: {
      commit: "b7c8d9e",
      dirty: true,
      changedPaths: ["src/prompts/answer.ts", "src/score/gates.ts", "notes/draft.md"],
    },
  });
}

/** A mock run with an unsigned question bank and a dirty tree: every warning at once. */
export function unsignedDirtyMockRun(root: string): BuiltRun {
  return writeFrameworkRun(root, {
    runId: "gamma-2030-03-05",
    mode: "mock",
    arms: ["A0-base", "A1-terse"],
    scenarios: 3,
    repetitions: 1,
    bank: "unsigned",
    git: {
      commit: "f0a1b2c",
      dirty: true,
      changedPaths: ["src/prompts/answer.ts", "src/bank/questions.json"],
    },
  });
}

/** An older run with no header: only `results.json`. Provenance is missing, and cases are named by free-text labels. */
export function legacyRun(root: string): BuiltLegacyRun {
  return writeLegacyRun(root, { runId: "legacy-2029-11-30" });
}

/**
 * A live run with failed and skipped work: one failed trial (its call failed but was billed, and its
 * evaluation has no gates so its pass rate cannot be computed), one skipped trial with no calls.
 */
export function failedAndSkippedRun(root: string): BuiltRun {
  return writeFrameworkRun(root, {
    runId: "delta-2030-03-06",
    arms: ["A0-base", "A1-terse"],
    scenarios: 3,
    repetitions: 1,
    git: CLEAN,
    plan: (key) => {
      if (key.armId === "A0-base" && key.scenarioId === "sc-02") {
        return {
          state: "failed",
          error: "model refused the request",
          calls: [{ status: "failed", usd: 0.004 }],
          evaluation: { passed: 0, total: 0, pendingReview: false },
          output: false,
        };
      }
      if (key.armId === "A1-terse" && key.scenarioId === "sc-03") {
        return { state: "skipped", calls: [], evaluation: undefined, output: false };
      }
      return {};
    },
  });
}

/** A live run that stopped part-way: one trial dispatched a paid call and never recorded its outcome. */
export function interruptedPaidCallRun(root: string): BuiltRun {
  return writeFrameworkRun(root, {
    runId: "delta-2030-03-07",
    arms: ["A0-base"],
    scenarios: 4,
    repetitions: 1,
    git: CLEAN,
    unfinished: true,
    plan: (key) =>
      key.scenarioId === "sc-03"
        ? { state: "interrupted", calls: [{ status: "no_outcome" }], evaluation: undefined, output: false }
        : key.scenarioId === "sc-04"
          ? { state: "interrupted", calls: [], evaluation: undefined, output: false }
          : {},
  });
}

/** A live run in which one completed call's outcome reported no cost, so its cost is unknown (not zero). */
export function unknownCostRun(root: string): BuiltRun {
  return writeFrameworkRun(root, {
    runId: "delta-2030-03-08",
    arms: ["A0-base"],
    scenarios: 3,
    repetitions: 1,
    git: CLEAN,
    plan: (key) => (key.scenarioId === "sc-02" ? { calls: [{ status: "succeeded", usd: null }] } : {}),
  });
}

/** Every named case, for tests that sweep them. */
export const syntheticCases = {
  multiArmLiveRun,
  reviewedRun,
  incompleteReviewRun,
  mockRun,
  unsignedDirtyMockRun,
  failedAndSkippedRun,
  interruptedPaidCallRun,
  unknownCostRun,
} as const;

/**
 * Two live runs shaped like a corrected scorer, each over 25 scenarios and two repetitions, sharing the
 * arm `A0-current`.
 *
 * - `before` was scored at commit `6fddcb9` and never reviewed: every `A0-current` trial is pending.
 * - `after` was scored at commit `127e772` (the corrected scorer; the evaluator id and revision are the
 *   same) and reviewed in one round that amended all 50 `A0-current` trials. Five scenarios (`sc-03` to
 *   `sc-07`) have a changed digest, and so a changed expectation hash. Scenario `sc-10` gained a passed
 *   gate in its first repetition, and `sc-11` lost passed gates in both.
 */
export function scorerCorrectionRuns(root: string): { before: BuiltRun; after: BuiltRun } {
  const before = writeFrameworkRun(root, {
    runId: "scorer-2030-04-01",
    arms: ["A0-current", "A1-terse"],
    scenarios: 25,
    repetitions: 2,
    git: { commit: "6fddcb9", dirty: false, changedPaths: [] },
  });
  const after = writeFrameworkRun(root, {
    runId: "scorer-2030-04-02",
    arms: ["A0-current", "A2-verbose"],
    scenarios: 25,
    repetitions: 2,
    git: { commit: "127e772", dirty: false, changedPaths: [] },
    changedScenarios: ["sc-03", "sc-04", "sc-05", "sc-06", "sc-07"],
    reviews: [(key) => key.armId === "A0-current"],
    plan: (key, _index, base) => {
      if (key.armId !== "A0-current" || base.evaluation === undefined) return {};
      if (key.scenarioId === "sc-10") return { evaluation: { ...base.evaluation, passed: 4 } };
      if (key.scenarioId === "sc-11") return { evaluation: { ...base.evaluation, passed: 2 } };
      return {};
    },
  });
  return { before, after };
}
