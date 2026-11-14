import { createHash } from "node:crypto";
import { AssessRefusedError, defineAdapter } from "@assay/adapter-contract";
import type { Adapter, AssessOutput, AssessRequest, OperationDestination } from "@assay/adapter-contract";
import { SCHEMA_VERSIONS, identityKey, known, recordId } from "@assay/records";
import type { AssessmentRecord, EvaluationRecord, Evaluator } from "@assay/records";
import { referenceAdapter } from "./adapter";

// A synthetic model-based scorer, used only to prove that Assay gates a spending `assess` and records
// what it used. It calls no model and no network: its "verdicts" are a function of the output bytes
// and the usage it reports is invented (a flat rate per call), so a test can see the numbers arrive.

export const SYNTHETIC_MODEL = "synthetic-judge-1";
export const SYNTHETIC_PROMPT = "Is the answer complete? (synthetic prompt; no model is called)";
export const SYNTHETIC_RATE_USD = 0.0004;

export interface SyntheticJudgeOptions {
  /** Whether the judge honors the project's spend control. Default `supported`. */
  readonly spendControl?: "supported" | "unsupported";
  /** Where the judge would send evidence. Default local. */
  readonly destination?: OperationDestination;
  /** Calls made, for a test that wants to see that none happened when refused. */
  readonly onCall?: () => void;
  /**
   * `invalid-output`: the judge does its work and reports its usage, then returns records that are not
   * a new assessment (the assessment is left out), the way a faulty adapter that has already spent would.
   */
  readonly fault?: "invalid-output";
}

export function syntheticJudgeAdapter(options: SyntheticJudgeOptions = {}): Adapter {
  const judge = async (request: AssessRequest): Promise<AssessOutput> => {
    options.onCall?.();
    if (request.evaluator.id !== "synthetic-judge") {
      throw new AssessRefusedError(
        `the synthetic judge offers evaluator synthetic-judge, not ${request.evaluator.id}`,
      );
    }
    const evaluator: Evaluator = {
      id: "synthetic-judge",
      revision: "1",
      kind: "ai",
      scorerCommit: known("1dd9e00"),
      model: SYNTHETIC_MODEL,
      prompt: SYNTHETIC_PROMPT,
    };
    const evaluations: EvaluationRecord[] = [];
    let inputTokens = 0;
    const unassessed: { trial: string; reason: string }[] = [];
    for (const trial of request.trials) {
      if (trial.judged === undefined) {
        unassessed.push({
          trial: trial.identity,
          reason: "the assessment being rescored holds no judgment of this trial",
        });
        continue;
      }
      const output = trial.outputs.find((o) => o.role === "response");
      if (output === undefined) {
        unassessed.push({ trial: trial.identity, reason: "the trial saved no response output" });
        continue;
      }
      const bytes = await output.bytes();
      inputTokens += bytes.byteLength;
      evaluations.push({
        kind: "evaluation",
        schemaVersion: SCHEMA_VERSIONS.evaluation,
        project: request.project,
        suite: trial.observation.suite,
        trial: identityKey(trial.observation),
        observation: trial.id,
        sourceEvaluationId: `judge-${createHash("sha256").update(`${request.label}|${trial.identity}`).digest("hex").slice(0, 12)}`,
        evaluator,
        expectations: trial.judged.evaluation.expectations,
        results: [{ criterion: "rubric", state: bytes.byteLength % 2 === 0 ? "passed" : "failed" }],
        metrics: [],
      });
    }
    const cost = evaluations.length * SYNTHETIC_RATE_USD;
    if (request.spend?.capUsd !== undefined && cost > request.spend.capUsd) {
      throw new AssessRefusedError(
        `the judge would cost ${cost} USD, over the cap of ${request.spend.capUsd} USD`,
      );
    }
    evaluations.sort((a, b) => (a.trial < b.trial ? -1 : 1));
    const basis = request.basis.record;
    const assessment: AssessmentRecord = {
      kind: "assessment",
      schemaVersion: SCHEMA_VERSIONS.assessment,
      project: request.project,
      suite: basis.suite,
      run: basis.run,
      ...(basis.armId === undefined ? {} : { armId: basis.armId }),
      label: request.label,
      evaluator,
      expectationVersion: basis.expectationVersion,
      // The caller's settings are part of what was judged, so they are recorded with the result.
      settings: {
        ...(typeof request.settings === "object" &&
        request.settings !== null &&
        !Array.isArray(request.settings)
          ? request.settings
          : {}),
        scorer: { commit: "1dd9e00", dirty: false, changedPaths: [] },
        ...(unassessed.length === 0 ? {} : { unassessed }),
      },
      expectedTrials: basis.expectedTrials,
      members: evaluations.map((e) => ({
        trial: e.trial,
        evaluation: recordId(e),
        basis: "original" as const,
      })),
      metrics: [],
    };
    return {
      records: options.fault === "invalid-output" ? evaluations : [...evaluations, assessment],
      usage: {
        calls: evaluations.length,
        inputTokens,
        outputTokens: 8 * evaluations.length,
        cost: { basis: "billed", usd: cost },
      },
    };
  };

  // The judge only scores: it offers no `run`, so it is the reference adapter without that operation.
  const { run: _run, ...importing } = referenceAdapter;
  return defineAdapter({
    ...importing,
    name: "synthetic-judge",
    capabilities: {
      ...referenceAdapter.capabilities,
      operations: {
        import: { canSpend: false },
        assess: {
          canSpend: true,
          spendControl: options.spendControl ?? "supported",
          ...(options.destination === undefined ? {} : { destination: options.destination }),
        },
      },
    },
    assess: judge,
  });
}
