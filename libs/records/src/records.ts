import type { Digest } from "./canonical";
import { DIGEST_PATTERN } from "./canonical";
import type { Infer, Issue, Schema } from "./check";
import {
  arr,
  bool,
  int,
  json,
  literal,
  num,
  obj,
  oneOf,
  optional,
  pattern,
  refine,
  str,
  variants,
} from "./check";

export const RECORD_KINDS = ["source", "run", "observation", "artifact", "evaluation", "assessment"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

/**
 * The schema version each record kind is written at. A reader accepts a record only when its
 * version is in `SUPPORTED_SCHEMA_VERSIONS` for that kind; anything else fails validation with an
 * `unsupported_schema_version` issue instead of being interpreted on a guess.
 */
export const SCHEMA_VERSIONS = {
  source: 1,
  run: 1,
  observation: 1,
  artifact: 1,
  evaluation: 1,
  assessment: 1,
} as const satisfies Record<RecordKind, number>;

export const SUPPORTED_SCHEMA_VERSIONS: Readonly<Record<RecordKind, readonly number[]>> = {
  source: [1],
  run: [1],
  observation: [1],
  artifact: [1],
  evaluation: [1],
  assessment: [1],
};

/** Names a stored record version exactly: the kind plus the digest of its evidence content. */
export type RecordId<K extends RecordKind = RecordKind> = `${K}:${Digest}`;

/** A value that is either known or explicitly recorded as missing with a reason; never blank. */
export type Known<T> =
  { readonly state: "known"; readonly value: T } | { readonly state: "missing"; readonly reason: string };

/** Records a known value. */
export function known<T>(value: T): Known<T> {
  return { state: "known", value };
}

/** Records that a value is absent from the source, and why. */
export function missing<T = never>(reason: string): Known<T> {
  return { state: "missing", reason };
}

// ---------------------------------------------------------------------------------------------
// Shared building blocks
// ---------------------------------------------------------------------------------------------

const digest = pattern<Digest>(DIGEST_PATTERN, "a digest of the form sha256:<64 lowercase hex characters>");

const ref = <K extends RecordKind>(kind: K): Schema<RecordId<K>> =>
  pattern<RecordId<K>>(
    new RegExp(`^${kind}:sha256:[0-9a-f]{64}$`),
    `a ${kind} record id (${kind}:sha256:<hex>)`,
  );

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** Whether the matched components name a real calendar date and clock time (no rolling over). */
function isRealTimestamp(match: RegExpExecArray): boolean {
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = [1, 2, 3, 4, 5, 6, 7, 8].map(
    (i) => (match[i] === undefined ? 0 : Number(match[i])),
  ) as [number, number, number, number, number, number, number, number];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (daysInMonth ?? 0) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59
  );
}

const timestamp = refine(pattern(TIMESTAMP, "an ISO 8601 timestamp with a time zone"), (value, report) => {
  if (!isTimestamp(value)) report("", "is not a real date and time");
});

/** Whether a string is a timestamp a record accepts: ISO 8601, with a time zone, naming a real date and time. */
export function isTimestamp(value: string): boolean {
  const match = TIMESTAMP.exec(value);
  return match !== null && isRealTimestamp(match);
}

const knownOf = <T>(value: Schema<T>): Schema<Known<T>> =>
  variants("state", {
    known: obj({ state: literal("known"), value }),
    missing: obj({ state: literal("missing"), reason: str() }),
  }) as Schema<Known<T>>;

/** Where a call came from. `mock` and `replay` never bill. */
const origin = oneOf(["live", "mock", "replay"]);
export type Origin = Infer<typeof origin>;

const usd = refine(num(), (value, report) => {
  if (value < 0) report("", "cost must not be negative");
});

/** What a call cost. Unknown cost is its own case, never zero. */
const cost = variants("basis", {
  billed: obj({ basis: literal("billed"), usd }),
  not_billed: obj({ basis: literal("not_billed") }),
  unknown: obj({ basis: literal("unknown"), reason: str() }),
});
export type Cost = Infer<typeof cost>;

const call = refine(
  obj({
    sequence: int(0),
    origin,
    /** `unknown` means the call was dispatched but its outcome was never recorded. */
    status: oneOf(["succeeded", "failed", "unknown"]),
    cost,
    model: optional(str()),
    usage: optional(obj({ inputTokens: optional(int(0)), outputTokens: optional(int(0)) })),
    error: optional(str()),
  }),
  (value, report) => {
    if (value.origin !== "live" && value.cost.basis !== "not_billed") {
      report(`cost`, `a ${value.origin} call cannot be billed; its cost basis must be not_billed`);
    }
  },
);
export type Call = Infer<typeof call>;

const warning = obj({ code: str(), message: str(), details: optional(json()) });
export type Warning = Infer<typeof warning>;

/** Which scheme names a run. Legacy runs have no run header and get a namespaced identity. */
const runKey = obj({ scheme: oneOf(["native", "legacy"]), runId: str() });
export type RunKey = Infer<typeof runKey>;

const observationKey = variants("scheme", {
  native: obj({
    scheme: literal("native"),
    runId: str(),
    armId: str(),
    scenarioId: str(),
    repetition: int(0),
  }),
  legacy: obj({ scheme: literal("legacy"), runId: str(), caseKey: str() }),
});
export type ObservationKey = Infer<typeof observationKey>;

const metricValue = variants("state", {
  computed: obj({ state: literal("computed"), value: num() }),
  uncomputable: obj({ state: literal("uncomputable"), reason: str() }),
});

const metric = obj({
  name: str(),
  unit: knownOf(str()),
  direction: oneOf(["higher_is_better", "lower_is_better", "not_directional", "unknown"]),
  aggregation: oneOf(["count", "sum", "mean", "median", "min", "max", "rate", "none", "unknown"]),
  value: metricValue,
});
export type Metric = Infer<typeof metric>;

const metrics = refine(arr(metric), (value, report) => {
  const seen = new Set<string>();
  value.forEach((m, index) => {
    if (seen.has(m.name)) report(`[${index}].name`, `metric name ${JSON.stringify(m.name)} is repeated`);
    seen.add(m.name);
  });
});

const evaluator = refine(
  obj({
    id: str(),
    /** Revision as the source states it, written as text (a numeric revision 3 is "3"). */
    revision: str(),
    kind: oneOf(["deterministic", "human", "ai"]),
    /** Code revision of the scorer, when the adapter can attribute one. */
    scorerCommit: knownOf(str()),
    model: optional(str()),
    prompt: optional(str()),
  }),
  (value, report) => {
    if (value.kind === "ai") {
      if (value.model === undefined) report(`model`, "an ai evaluator must record its model");
      if (value.prompt === undefined) report(`prompt`, "an ai evaluator must record its prompt");
    }
  },
);
export type Evaluator = Infer<typeof evaluator>;

// ---------------------------------------------------------------------------------------------
// Record kinds
// ---------------------------------------------------------------------------------------------

const operationUsage = obj({
  calls: int(0),
  inputTokens: optional(int(0)),
  outputTokens: optional(int(0)),
  cost,
});
/** What a model-based operation used, as the adapter reports it. Unknown cost is its own case, never zero. */
export type OperationUsage = Infer<typeof operationUsage>;

/**
 * Problems with a value that should be an operation's usage, by the same rules the attempt record
 * applies to `operation.usage`; empty when it is one. Paths are relative to the usage.
 */
export function operationUsageProblems(value: unknown): string[] {
  const issues: Issue[] = [];
  operationUsage.check(value, "", issues);
  return issues.map((issue) => `${issue.path === "" ? "(usage)" : issue.path}: ${issue.message}`);
}

const operationDestination = variants("kind", {
  local: obj({ kind: literal("local") }),
  hosted: obj({ kind: literal("hosted"), name: str(), optedIn: literal(true) }),
});

const operationSpend = variants("state", {
  not_required: obj({ state: literal("not_required") }),
  authorized: obj({ state: literal("authorized"), control: literal("supported"), capUsd: optional(usd) }),
});

/** What every dispatched operation states: that the gate allowed it, where evidence went, and the spend grounds. */
const dispatchFields = {
  decision: literal("allowed"),
  destination: operationDestination,
  spend: operationSpend,
  usage: optional(operationUsage),
};

/** A reassessment starts from a stored assessment and verifies its output artifacts before the scorer reads them. */
const reassessmentFields = { basis: ref("assessment"), artifacts: arr(ref("artifact")), ...dispatchFields };

/**
 * What Assay recorded about an operation it dispatched, beyond importing a file. Only allowed
 * dispatches leave a record; a refusal stores nothing.
 *
 * - `assess`: an adapter's scorer ran over saved outputs. `record`: records computed elsewhere were
 *   recorded. Both name the assessment they started from, that the dispatch gate allowed them and on
 *   what grounds, the output artifacts verified before the scorer read them, and any usage.
 * - `run`: a project's own runner was delegated to and what it captured was imported. It names the
 *   mode requested, how the runner ended (`completed`, `interrupted`, `failed`: the runner's own
 *   report), the earlier run locations a replay was told to draw from, the gate's decision with its
 *   grounds (for a live run, the cap), and the usage the adapter reported. It sits on the source
 *   record of what the runner captured, which is outside the content digest, so importing the same
 *   files directly later is the same evidence.
 */
const operationAttempt = variants("name", {
  assess: obj({ name: literal("assess"), ...reassessmentFields }),
  record: obj({ name: literal("record"), ...reassessmentFields }),
  run: refine(
    obj({
      name: literal("run"),
      mode: oneOf(["mock", "replay", "live"]),
      outcome: oneOf(["completed", "interrupted", "failed"]),
      replayFrom: optional(arr(str())),
      ...dispatchFields,
    }),
    (value, report) => {
      // Only a live run spends, so only a live run states authorized spend; only a replay names what it replays.
      if ((value.mode === "live") !== (value.spend.state === "authorized")) {
        report(`spend`, "only a live run states authorized spend, and a live run must");
      }
      const replayed = value.replayFrom !== undefined && value.replayFrom.length > 0;
      if ((value.mode === "replay") !== replayed) {
        report(`replayFrom`, "a replay names the runs it replays from, and no other run does");
      }
    },
  ),
});
export type OperationAttempt = Infer<typeof operationAttempt>;
/** The attempt of a reassessment (`assess` or `record`). */
export type ReassessmentAttempt = Extract<OperationAttempt, { readonly name: "assess" | "record" }>;
/** The attempt of a delegated run. */
export type RunAttempt = Extract<OperationAttempt, { readonly name: "run" }>;

/**
 * The imported unit as the source system names it. `sourceId` and `contentDigest` are its logical
 * identity and content; `locator` (where it was physically read) and `attempt` (who imported it and
 * when) describe one import and are left out of the record's digest.
 */
const sourceSchema = obj({
  kind: literal("source"),
  schemaVersion: literal(SCHEMA_VERSIONS.source),
  project: str(),
  system: str(),
  sourceId: str(),
  contentDigest: digest,
  locator: str(),
  attempt: obj({
    importedAt: timestamp,
    adapter: obj({ name: str(), version: str() }),
    /** Present on the source record of a reassessment; an import has none. */
    operation: optional(operationAttempt),
  }),
});
export type SourceRecord = Infer<typeof sourceSchema>;

const runSchema = refine(
  obj({
    kind: literal("run"),
    schemaVersion: literal(SCHEMA_VERSIONS.run),
    project: str(),
    suite: str(),
    key: runKey,
    question: optional(str()),
    startedAt: knownOf(timestamp),
    completion: knownOf(oneOf(["completed", "interrupted", "failed"])),
    configuration: knownOf(json()),
    arms: arr(obj({ armId: str(), label: optional(str()), configuration: knownOf(json()) })),
    sourceState: obj({
      commit: knownOf(str()),
      dirty: knownOf(bool()),
      changedPaths: knownOf(arr(str())),
    }),
    dataset: knownOf(obj({ id: str(), digest: optional(digest) })),
    /** What a scenario digest covers, as the adapter declares it. Missing means input equivalence is unknown. */
    scenarioDigestCovers: knownOf(arr(oneOf(["input", "expectation", "dataset_context"]))),
    warnings: arr(warning),
    source: optional(ref("source")),
  }),
  (value, report) => {
    const seen = new Set<string>();
    value.arms.forEach((arm, index) => {
      if (seen.has(arm.armId)) report(`arms[${index}].armId`, `arm ${JSON.stringify(arm.armId)} is repeated`);
      seen.add(arm.armId);
    });
  },
);
export type RunRecord = Infer<typeof runSchema>;

const observationSchema = refine(
  obj({
    kind: literal("observation"),
    schemaVersion: literal(SCHEMA_VERSIONS.observation),
    project: str(),
    suite: str(),
    key: observationKey,
    scenarioDigest: knownOf(digest),
    outcome: oneOf(["completed", "failed", "skipped", "interrupted"]),
    error: optional(str()),
    /** Calls in the order made. Origin lives here; the observation's origin is derived from it. */
    calls: arr(call),
    outputs: arr(obj({ role: str(), artifact: ref("artifact") })),
    /** The observation this one reuses or replays. Present means it is not an independent repetition. */
    derivedFrom: optional(ref("observation")),
    source: optional(ref("source")),
  }),
  (value, report) => {
    if (value.outcome === "failed" && value.error === undefined) {
      report(`error`, "a failed observation must record its error");
    }
    let previous = -1;
    value.calls.forEach((c, index) => {
      if (c.sequence <= previous) {
        report(`calls[${index}].sequence`, "call sequence numbers must be strictly increasing");
      }
      previous = c.sequence;
      if (c.origin === "replay" && value.derivedFrom === undefined) {
        report(`derivedFrom`, "an observation with a replay call must link the observation it derives from");
      }
    });
  },
);
export type ObservationRecord = Infer<typeof observationSchema>;

/**
 * A reference to preserved content. `name` is a location-independent name inside `scope` (usually a
 * run); `locator` says where the bytes are now and is left out of the digest, so the same content
 * found in two places is one artifact. Whether the bytes are still there and unchanged is the result
 * of a verification (see `ArtifactAvailability`), never a field of this record.
 */
const artifactSchema = obj({
  kind: literal("artifact"),
  schemaVersion: literal(SCHEMA_VERSIONS.artifact),
  project: str(),
  scope: str(),
  name: str(),
  contentDigest: digest,
  size: int(0),
  mediaType: optional(str()),
  /**
   * `captured` means Assay holds a copy in its copy area (`<store file>.captured`); the locator is
   * relative to that area, and the artifact is verified there and nowhere else, so one declared
   * `captured` whose bytes Assay did not place there reads `missing`. Deleting a copy works only on a
   * file in that area. No operation of this build places one. `referenced` means the bytes stay where
   * the project keeps them, and Assay never touches them.
   */
  custody: oneOf(["captured", "referenced"]),
  locator: str(),
  source: optional(ref("source")),
});
export type ArtifactRecord = Infer<typeof artifactSchema>;

/**
 * The states an artifact is reported in. Most are the outcome of checking the record against the
 * bytes now at its locator, produced on use. `deleted` is different: it is not found by looking, it is
 * known because the user deleted Assay's own copy and the store recorded that. It is distinct from
 * `missing` (nothing there, and nobody said why) and is never stored on the artifact record.
 */
export const ARTIFACT_AVAILABILITY = [
  "captured",
  "referenced",
  "changed",
  "missing",
  "unverifiable",
  "deleted",
] as const;
export type ArtifactAvailability = (typeof ARTIFACT_AVAILABILITY)[number];

const criterionResult = obj({
  criterion: str(),
  state: oneOf(["passed", "failed", "not_evaluated", "inapplicable", "error"]),
  detail: optional(str()),
});
export type CriterionResult = Infer<typeof criterionResult>;

/**
 * One evaluator's judgment of one trial. `trial` is the observation's identity key (see
 * `identityKey`), which stays the same across stored versions; `observation` names the exact version
 * judged. `sourceEvaluationId` is the id the source gave this evaluation, which tells apart amendments
 * that share trial, evaluator, and revision. An amendment points at the evaluation it `supersedes`;
 * both stay.
 */
const evaluationSchema = refine(
  obj({
    kind: literal("evaluation"),
    schemaVersion: literal(SCHEMA_VERSIONS.evaluation),
    project: str(),
    suite: str(),
    trial: str(),
    observation: ref("observation"),
    sourceEvaluationId: str(),
    evaluator,
    expectations: knownOf(digest),
    results: arr(criterionResult),
    metrics,
    supersedes: optional(ref("evaluation")),
    source: optional(ref("source")),
  }),
  (value, report) => {
    const seen = new Set<string>();
    value.results.forEach((r, index) => {
      if (seen.has(r.criterion)) {
        report(`results[${index}].criterion`, `criterion ${JSON.stringify(r.criterion)} is repeated`);
      }
      seen.add(r.criterion);
    });
  },
);
export type EvaluationRecord = Infer<typeof evaluationSchema>;

/**
 * A selectable population of per-trial evaluations with explicit membership: exactly one evaluation
 * per trial, sorted by `trial`. `basis` says why a member is there. In an original population every
 * member is `original`. A reviewed population `supersedes` the original and holds, for each trial,
 * the latest `amended` evaluation where one exists and otherwise the `carried_forward` original, so
 * partial review stays visible and no judgment is counted twice. `label` names the population within
 * its run, arm, and evaluator (for example "original" or "reviewed-1").
 */
const assessmentSchema = refine(
  obj({
    kind: literal("assessment"),
    schemaVersion: literal(SCHEMA_VERSIONS.assessment),
    project: str(),
    suite: str(),
    run: runKey,
    armId: optional(str()),
    label: str(),
    evaluator,
    expectationVersion: knownOf(str()),
    settings: json(),
    /** How many trials the population could cover, the denominator for unassessed counts. */
    expectedTrials: knownOf(int(0)),
    members: arr(
      obj({
        trial: str(),
        evaluation: ref("evaluation"),
        basis: oneOf(["original", "amended", "carried_forward"]),
      }),
    ),
    metrics,
    supersedes: optional(ref("assessment")),
    source: optional(ref("source")),
  }),
  (value, report) => {
    let previous: string | undefined;
    value.members.forEach((m, index) => {
      if (previous !== undefined && m.trial <= previous) {
        report(
          `members[${index}].trial`,
          previous === m.trial
            ? `trial ${JSON.stringify(m.trial)} appears twice; a population holds one evaluation per trial`
            : "members must be sorted by trial",
        );
      }
      previous = m.trial;
      if (m.basis !== "original" && value.supersedes === undefined) {
        report(`supersedes`, `a population with ${m.basis} members must supersede the population it revises`);
      }
    });
    if (value.expectedTrials.state === "known" && value.members.length > value.expectedTrials.value) {
      report(`expectedTrials`, "expectedTrials is smaller than the number of members");
    }
  },
);
export type AssessmentRecord = Infer<typeof assessmentSchema>;

export type AnyRecord =
  SourceRecord | RunRecord | ObservationRecord | ArtifactRecord | EvaluationRecord | AssessmentRecord;

export const RECORD_SCHEMAS: Readonly<Record<RecordKind, Schema<AnyRecord>>> = {
  source: sourceSchema,
  run: runSchema,
  observation: observationSchema,
  artifact: artifactSchema,
  evaluation: evaluationSchema,
  assessment: assessmentSchema,
};
