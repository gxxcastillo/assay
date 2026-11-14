import type { Destination } from "@assay/adapter-contract";
import type { AssessDeclaration, EvaluatorReference } from "@assay/adapter-contract";
import { digestJson, identityKey, recordId, validateRecord } from "@assay/records";
import type {
  AssessmentRecord,
  EvaluationRecord,
  Json,
  OperationAttempt,
  OperationUsage,
  RecordId,
  SourceRecord,
} from "@assay/records";

// The attempt record: a `source` record that names the operation, the adapter, what the dispatch gate
// decided and on what grounds, the artifacts verified, and any usage. Evaluations and the assessment
// link to it. Its identity follows the new assessment's, and its content follows what was done and
// what came out, so doing the same again produces the same record and is a no-op.

export interface AttemptInput {
  readonly project: string;
  readonly system: string;
  readonly adapter: { readonly name: string; readonly version: string };
  readonly assessedAt: string;
  readonly operation: OperationAttempt["name"];
  readonly basis: RecordId<"assessment">;
  readonly destination: Destination;
  readonly declaration: Pick<AssessDeclaration, "canSpend">;
  readonly spend: { readonly authorized: boolean; readonly capUsd?: number } | undefined;
  readonly artifacts: readonly RecordId<"artifact">[];
  readonly evaluator: EvaluatorReference;
  readonly settings: Json;
  readonly label: string;
}

export function operationOf(input: AttemptInput, usage: OperationUsage | undefined): OperationAttempt {
  return {
    name: input.operation,
    basis: input.basis,
    decision: "allowed",
    destination:
      input.destination.kind === "local"
        ? { kind: "local" }
        : { kind: "hosted", name: input.destination.name, optedIn: true },
    spend: input.declaration.canSpend
      ? {
          state: "authorized",
          control: "supported",
          ...(input.spend?.capUsd === undefined ? {} : { capUsd: input.spend.capUsd }),
        }
      : { state: "not_required" },
    artifacts: [...input.artifacts].sort(),
    ...(usage === undefined ? {} : { usage }),
  };
}

/** The attempt record for what was produced. */
export function attemptRecord(
  input: AttemptInput,
  assessment: AssessmentRecord,
  evaluations: readonly EvaluationRecord[],
  usage: OperationUsage | undefined,
): SourceRecord {
  const produced = [recordId(assessment), ...evaluations.map((e) => recordId(e))].sort();
  return {
    kind: "source",
    schemaVersion: 1,
    project: input.project,
    system: input.system,
    sourceId: `assess:${digestJson(identityKey(assessment))}`,
    // What was done and what came out, never who was authorized or when, so repeating it changes nothing.
    contentDigest: digestJson({
      operation: input.operation,
      basis: input.basis,
      evaluator: input.evaluator,
      settings: input.settings,
      label: input.label,
      artifacts: [...input.artifacts].sort(),
      produced,
    }),
    locator: `assess:${input.basis}`,
    attempt: {
      importedAt: input.assessedAt,
      adapter: input.adapter,
      operation: operationOf(input, usage),
    },
  };
}

/** Problems with the attempt's own fields (a timestamp that is not one), found before anything is dispatched. */
export function attemptProblems(input: AttemptInput): string[] {
  const draft = attemptRecordShell(input);
  const result = validateRecord(draft);
  return result.ok ? [] : result.issues.map((i) => `${i.path || "(record)"}: ${i.message}`);
}

function attemptRecordShell(input: AttemptInput): SourceRecord {
  return {
    kind: "source",
    schemaVersion: 1,
    project: input.project,
    system: input.system,
    sourceId: "draft",
    contentDigest: digestJson(null),
    locator: "draft",
    attempt: {
      importedAt: input.assessedAt,
      adapter: input.adapter,
      operation: operationOf(input, undefined),
    },
  };
}
