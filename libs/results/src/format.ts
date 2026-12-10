import {
  arr,
  bool,
  count,
  digest,
  json,
  jsonObject,
  knownOf,
  name,
  num,
  obj,
  oneOf,
  optional,
  text,
  timestamp,
} from "./check";
import type { Infer } from "./check";

// The research-results format, version 1: one manifest, `research-results.json`, which is one
// delivery about one execution, with an optional JSON Lines file of per-case results and the files it
// refers to, all inside the manifest's directory. The types are derived from the schemas that check
// them. See ../README.md.

export const RESULTS_FILE = "research-results.json";

/** The one format version this library reads. A manifest stating anything else is refused unread. */
export const RESULTS_FORMAT_VERSION = "research-results/1";

const fileFields = { path: text(), digest: digest(), size: count() };

const metric = obj({
  name: name(),
  value: knownMetricValue(),
  /** Stated exactly when the project declares a denominator for the metric. */
  denominator: optional(count()),
});

function knownMetricValue() {
  const computed = obj({ state: oneOf(["computed"]), value: num() });
  const uncomputable = obj({ state: oneOf(["uncomputable"]), reason: text() });
  const schema: typeof computed | typeof uncomputable = {
    check(value, path, issues) {
      const state = (value as { state?: unknown } | null)?.state;
      (state === "uncomputable" ? uncomputable : computed).check(value, path, issues);
    },
  };
  return schema;
}

const assessment = obj({
  armId: name(),
  /** The scoring rule. It is the assessment's label. */
  scoring: name(),
  evaluator: obj({
    id: name(),
    revision: name(),
    kind: oneOf(["deterministic", "human", "ai"]),
    model: optional(text()),
    prompt: optional(text()),
  }),
  /** The scorer's code: a commit, or a digest of the scripts that scored. */
  implementation: knownOf(text()),
  expectationVersion: knownOf(text()),
  settings: obj({
    context: optional(jsonObject()),
    protocol: optional(jsonObject()),
  }),
  /** How many cases the arm should have. Stated exactly when the manifest has per-case results. */
  expectedCases: optional(count()),
  metrics: arr(metric),
});
export type ResultsAssessment = Infer<typeof assessment>;

export const manifestSchema = obj({
  formatVersion: oneOf([RESULTS_FORMAT_VERSION]),
  /** Saved by the producer before or at execution; never made when the results are read. */
  executionId: name(),
  /**
   * Stated by a manifest that adds to an execution, such as with another scoring: it names that one
   * delivery, which is not edited afterwards. The execution's own results state none.
   */
  addition: optional(name()),
  protocol: obj({ name: name(), revision: name() }),
  assembled: oneOf(["at_execution", "after_execution"]),
  question: knownOf(text()),
  startedAt: knownOf(timestamp()),
  completion: knownOf(oneOf(["completed", "interrupted", "failed"])),
  sourceState: obj({
    commit: knownOf(text()),
    dirty: knownOf(bool()),
    changedPaths: knownOf(arr(text())),
  }),
  dataset: knownOf(obj({ id: text(), digest: optional(digest()) })),
  configuration: knownOf(json()),
  arms: arr(obj({ armId: name(), label: optional(text()), configuration: knownOf(json()) }), { min: 1 }),
  assessments: arr(assessment, { min: 1 }),
  artifacts: arr(obj({ role: name(), ...fileFields })),
  cases: optional(obj(fileFields)),
  warnings: optional(arr(obj({ code: name(), message: text() }))),
  /** Free text kept in the manifest only; it is not copied into any record. */
  notes: optional(arr(text())),
});
export type ResultsManifest = Infer<typeof manifestSchema>;

/** A digest, or why there is none. The reason is a name, so no text of a case can travel in it. */
const knownDigest = knownOf(digest(), name());

export const caseSchema = obj({
  armId: name(),
  caseId: name(),
  outcome: oneOf(["completed", "failed", "skipped", "interrupted"]),
  /** Required for a failed case, and not allowed for a completed one. A name, not a message. */
  errorCode: optional(name()),
  scenarioDigest: knownDigest,
  /** Paths of listed artifacts that hold the saved evidence of this case. */
  evidence: optional(arr(text())),
  verdicts: arr(
    obj({
      scoring: name(),
      expectationDigest: knownDigest,
      criteria: arr(
        obj({
          criterion: name(),
          state: oneOf(["passed", "failed", "not_evaluated", "inapplicable", "error"]),
        }),
        { min: 1 },
      ),
    }),
  ),
});
export type ResultsCase = Infer<typeof caseSchema>;
